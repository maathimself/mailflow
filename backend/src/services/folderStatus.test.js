import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
vi.mock('./db.js', () => ({ query: vi.fn() }));
import { query } from './db.js';
import { validFolderStatus, observeFolder, folderNeedsSync, checkpointFolderStatus, publicFolderCounts, FolderStatusMonitor, folderStaleMs, STATUS_FOLDER_BATCH, STATUS_STALE_MS } from './folderStatus.js';
const good = { messages: 10, unseen: 3, uidNext: 42, uidValidity: 8n, highestModseq: 9007199254740993n };
beforeEach(() => { query.mockReset(); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
describe('independent server observations', () => {
  it.each([false, null, {}, { ...good, unseen: undefined }, { ...good, unseen: 11 }, { ...good, messages: -1 }])('rejects unavailable/incomplete STATUS: %s', response => {
    expect(validFolderStatus(response)).toBe(false);
  });
  it('accepts a verified empty folder', () => {
    expect(validFolderStatus({ ...good, messages: 0, unseen: 0 })).toBe(true);
  });
  it('saves independent counts, a pre-request revision, and exact modseq precision', async () => {
    query.mockResolvedValueOnce({ rows: [{ revision: '13', started_at: new Date(0) }] }).mockResolvedValueOnce({ rows: [{ id: 'f' }] });
    const client = { status: vi.fn().mockResolvedValue(good) };
    expect(await observeFolder(client, 'a', 'Sent')).toBe(good);
    expect(client.status).toHaveBeenCalledWith('Sent', expect.objectContaining({ messages: true, unseen: true }));
    expect(query.mock.calls[1][0]).toContain('status_attempt_revision < $9');
    expect(query.mock.calls[1][1]).toEqual(['a', 'Sent', 10, 3, 42, '8', '9007199254740993', new Date(0), '13']);
    expect(query.mock.calls[1][0]).not.toContain('status_synced_at');
  });
  it.each([0, -1, 1.5, '42', Number.MAX_SAFE_INTEGER + 1])('still rejects a UIDNEXT that is no UID: %s', uidNext => {
    expect(validFolderStatus({ ...good, uidNext })).toBe(false);
  });
  it('accepts a STATUS without UIDNEXT (163.com Coremail, #927)', () => {
    const coremail = { messages: good.messages, unseen: good.unseen, uidValidity: good.uidValidity };
    expect(validFolderStatus(coremail)).toBe(true);
    expect(validFolderStatus({ ...coremail, uidNext: null })).toBe(true);
  });
  it('saves a STATUS without UIDNEXT with UIDNEXT unknown, not undefined', async () => {
    query.mockResolvedValueOnce({ rows: [{ revision: '14', started_at: new Date(0) }] }).mockResolvedValueOnce({ rows: [{ id: 'f' }] });
    const coremail = { messages: 61, unseen: 0, uidValidity: 1 };
    expect(await observeFolder({ status: async () => coremail }, 'a', 'INBOX')).toBe(coremail);
    expect(query.mock.calls[1][1]).toEqual(['a', 'INBOX', 61, 0, null, '1', null, new Date(0), '14']);
  });
  it('does not return a superseded observation for scheduling', async () => {
    query.mockResolvedValueOnce({ rows: [{ revision: '1', started_at: new Date(0) }] }).mockResolvedValueOnce({ rows: [] });
    expect(await observeFolder({ status: async () => good }, 'a', 'INBOX')).toBeNull();
  });
  it('a false STATUS records failure without writing zero counts or erasing the last good sample', async () => {
    query.mockResolvedValueOnce({ rows: [{ revision: '2' }] }).mockResolvedValueOnce({ rows: [] });
    await expect(observeFolder({ status: async () => false }, 'a', 'INBOX')).rejects.toThrow('Incomplete');
    expect(query.mock.calls[1][0]).toContain('status_error');
    expect(query.mock.calls[1][0]).not.toContain('server_unread_count');
  });
  it('destroys a hung status transport and records failure', async () => {
    vi.useFakeTimers();
    query.mockResolvedValueOnce({ rows: [{ revision: '2' }] }).mockResolvedValueOnce({ rows: [] });
    const client = { status: () => new Promise(() => {}), close: vi.fn() };
    const checked = expect(observeFolder(client, 'a', 'INBOX')).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(10000);
    await checked;
    expect(client.close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});
describe('completed sync checkpoints', () => {
  const row = { status_synced_at: new Date(0), status_synced_uid_validity: '8', status_synced_uid_next: '42', status_synced_modseq: '9007199254740993', cached_total: '10', cached_unread: '3' };
  it('skips a recently verified unchanged folder', () => expect(folderNeedsSync(row, good, 1)).toBe(false));
  it.each([
    { ...good, uidNext: 43 }, { ...good, uidValidity: 9n }, { ...good, unseen: 2 },
    { ...good, messages: 9 }, { ...good, highestModseq: 9007199254740994n },
  ])('notices arrivals, rebuilds, flags, expunges, and exact modseq changes', status => expect(folderNeedsSync(row, status, 1)).toBe(true));
  describe('without UIDNEXT (#927)', () => {
    const noNext = { ...good, uidNext: undefined };
    it('skips a recently verified unchanged folder instead of resyncing it every cycle', () => {
      expect(folderNeedsSync({ ...row, status_synced_uid_next: null }, noNext, 1)).toBe(false);
      // A server that stops sending UIDNEXT after it once did is not a change either.
      expect(folderNeedsSync(row, noNext, 1)).toBe(false);
    });
    it.each([{ ...noNext, messages: 11 }, { ...noNext, unseen: 2 }, { ...noNext, uidValidity: 9n }])(
      'still notices arrivals, read changes and rebuilds: %o', status => expect(folderNeedsSync(row, status, 1)).toBe(true));
    it('still verifies membership periodically', () => expect(folderNeedsSync(row, noNext, 15 * 60000)).toBe(true));
  });
  it('checkpoints a completed sync without UIDNEXT as unknown', async () => {
    query.mockResolvedValueOnce({ rows: [] });
    await checkpointFolderStatus('a', 'INBOX', { messages: 61, unseen: 0, uidValidity: 1 });
    expect(query.mock.calls[0][1]).toEqual(['a', 'INBOX', null, '1', null]);
  });
  it('periodically verifies equal-count membership and retries uncompleted ingestion', () => {
    expect(folderNeedsSync(row, good, 15*60000)).toBe(true);
    expect(folderNeedsSync({ ...row, status_synced_at: null }, good, 1)).toBe(true);
  });
  it('does not present cache counts as verified server counts', () => {
    expect(publicFolderCounts({ total_count: 10, unread_count: 4 }, 0)).toMatchObject({ total_count: null, unread_count: null, cached_total_count: 10, counts_known: false, counts_stale: true });
    expect(publicFolderCounts({ server_counts_at: new Date(0), server_total_count: '0', server_unread_count: '0', status_error: 'offline' }, 1)).toMatchObject({ unread_count: 0, counts_known: true, counts_stale: true });
  });
});
describe('bounded background monitor', () => {
  it('coalesces overlapping cycles and queues sync only after releasing the status connection', async () => {
    const events = [];
    query.mockImplementation(async sql => sql.includes('SELECT f.*') ? { rows: [{ path: 'INBOX' }] }
      : sql.includes('nextval') ? { rows: [{ revision: '1', started_at: new Date(0) }] } : { rows: [{ id: 'f' }] });
    const monitor = new FolderStatusMonitor({
      withClient: async (_a, fn) => { events.push('open'); await fn({ status: async () => good }); events.push('close'); },
      enqueueSync: () => { events.push('sync'); return true; }, broadcast: vi.fn(),
    });
    const a = { id: 'a', user_id: 'u' };
    const first = monitor.refresh(a);
    expect(monitor.refresh(a)).toBe(first);
    await first;
    await monitor.refresh(a);
    expect(events).toEqual(['open', 'close', 'sync']);
    expect(query.mock.calls[0][0]).toContain('NOT f.no_select');
    expect(query.mock.calls[0][0]).toContain('LIMIT $2');
    expect(query.mock.calls[0][1]).toEqual(['a', STATUS_FOLDER_BATCH, []]);
  });
  it('does not let repeated Inbox ingestion failures starve unattempted folders', async () => {
    query.mockImplementation(async sql => sql.includes('SELECT f.*')
      ? { rows: [{ path: 'INBOX', status_sync_attempted_at: new Date(1000) }, { path: 'Sent' }] }
      : sql.includes('nextval') ? { rows: [{ revision: '1', started_at: new Date(0) }] } : { rows: [{ id: 'f' }] });
    const enqueueSync = vi.fn().mockReturnValue(true);
    const monitor = new FolderStatusMonitor({ withClient: async (_a, fn) => fn({ status: async () => good }), enqueueSync, broadcast: vi.fn() });
    await monitor.refresh({ id: 'a' });
    expect(enqueueSync.mock.calls[0][1]).toBe('Sent');
  });

  it('prioritizes a measured cache gap over the first verification of an unchanged folder', async () => {
    query.mockImplementation(async sql => sql.includes('SELECT f.*')
      ? { rows: [{ path: 'Sent', cached_total: '10', cached_unread: '3' }, { path: 'INBOX', cached_total: '9', cached_unread: '3', status_sync_attempted_at: new Date(1000) }] }
      : sql.includes('nextval') ? { rows: [{ revision: '1', started_at: new Date(0) }] } : { rows: [{ id: 'f' }] });
    const enqueueSync = vi.fn().mockReturnValue(true);
    const monitor = new FolderStatusMonitor({ withClient: async (_a, fn) => fn({ status: async () => good }), enqueueSync, broadcast: vi.fn() });
    await monitor.refresh({ id: 'a' });
    expect(enqueueSync.mock.calls[0][1]).toBe('INBOX');
  });

  it('stops the folder walk when the client dies mid-cycle, bounding it to one close', async () => {
    // A timed-out STATUS destroys the transport (observeFolder's fuse). On a
    // secondaryOverPool provider that transport is the account's ONE pooled session, so
    // the walk must not go on to fail the remaining folders against a dead client: the
    // break is what bounds the cost to one close (and one later gated grow) per cycle
    // (#474 round 5 review).
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    query.mockImplementation(async sql => sql.includes('SELECT f.*')
      ? { rows: [{ path: 'INBOX' }, { path: 'Sent' }, { path: 'Trash' }] }
      : sql.includes('nextval') ? { rows: [{ revision: '1', started_at: new Date(0) }] } : { rows: [] });
    const client = {
      usable: true,
      status: vi.fn(() => { client.usable = false; return Promise.reject(new Error('Folder STATUS timed out')); }),
    };
    const monitor = new FolderStatusMonitor({ withClient: async (_a, fn) => fn(client), enqueueSync: vi.fn(), broadcast: vi.fn() });
    await monitor.refresh({ id: 'a' });
    expect(client.status).toHaveBeenCalledTimes(1); // Sent and Trash waited for the next cycle
  });

  // #701: the STATUS after a delete was dropped when another cycle had started less than 5s
  // before, so the deleted message stayed on the badge until the next periodic cycle.
  const countingMonitor = () => {
    query.mockImplementation(async sql => sql.includes('SELECT f.*') ? { rows: [{ path: 'INBOX' }] }
      : sql.includes('nextval') ? { rows: [{ revision: '1', started_at: new Date(0) }] } : { rows: [{ id: 'f' }] });
    const withClient = vi.fn(async (_a, fn) => fn({ status: async () => good }));
    return { withClient, monitor: new FolderStatusMonitor({ withClient, enqueueSync: () => false, broadcast: vi.fn() }) };
  };
  it('holds a forced refresh asked for inside the minimum interval instead of dropping it', async () => {
    vi.useFakeTimers();
    const { withClient, monitor } = countingMonitor();
    const a = { id: 'a' };
    await monitor.refresh(a);
    await vi.advanceTimersByTimeAsync(2000);
    await monitor.refresh(a, { force: true });
    await monitor.refresh(a, { force: true });
    expect(withClient).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3000);
    expect(withClient).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60000);
    expect(withClient).toHaveBeenCalledTimes(2);
  });
  it('runs a forced refresh asked for during a cycle again once that cycle is done', async () => {
    vi.useFakeTimers();
    const { withClient, monitor } = countingMonitor();
    let release;
    withClient.mockImplementationOnce(async (_a, fn) => { await new Promise(r => { release = r; }); return fn({ status: async () => good }); });
    const a = { id: 'a' };
    const first = monitor.refresh(a);
    await vi.advanceTimersByTimeAsync(0);
    expect(monitor.refresh(a, { force: true })).toBe(first);
    release();
    await first;
    await vi.advanceTimersByTimeAsync(5000);
    expect(withClient).toHaveBeenCalledTimes(2);
  });
  it('does not hold a forced refresh for an account in failure backoff', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { withClient, monitor } = countingMonitor();
    withClient.mockRejectedValueOnce(new Error('offline'));
    const a = { id: 'a' };
    await monitor.refresh(a);
    await vi.advanceTimersByTimeAsync(2000);
    await monitor.refresh(a, { force: true });
    await vi.advanceTimersByTimeAsync(10000);
    expect(withClient).toHaveBeenCalledTimes(1);
  });
  it('checks the folders a change touched in the next cycle, on top of the rotation (#708)', async () => {
    vi.useFakeTimers();
    const { monitor } = countingMonitor();
    const a = { id: 'a' };
    monitor.noteChangedFolders('a', ['Projects', undefined, '', 'Trash', 'Projects']);
    await monitor.refresh(a);
    const selects = () => query.mock.calls.filter(([sql]) => sql.includes('SELECT f.*'));
    expect(selects()[0][0]).toContain("(f.path='INBOX') DESC, (f.path = ANY($3::text[])) DESC");
    expect(selects()[0][1]).toEqual(['a', STATUS_FOLDER_BATCH + 2, ['Projects', 'Trash']]);
    await vi.advanceTimersByTimeAsync(60000);
    await monitor.refresh(a);
    expect(selects()[1][1]).toEqual(['a', STATUS_FOLDER_BATCH, []]);
  });
  it('still owes a changed folder its check when the cycle that took it fails', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { withClient, monitor } = countingMonitor();
    withClient.mockRejectedValueOnce(new Error('offline'));
    const a = { id: 'a' };
    monitor.noteChangedFolders('a', ['Projects']);
    await monitor.refresh(a);
    await vi.advanceTimersByTimeAsync(60000);
    await monitor.refresh(a);
    const selects = query.mock.calls.filter(([sql]) => sql.includes('SELECT f.*'));
    expect(selects.map(c => c[1][2])).toEqual([['Projects'], ['Projects']]);
  });
  // #958: Dovecot lists a deleted folder that still has a subfolder, and refuses its STATUS.
  const missingFolderMonitor = (statusError, missing = 'INBOX.Clients') => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    query.mockImplementation(async sql => sql.includes('SELECT f.*')
      ? { rows: [{ path: 'INBOX' }, { path: 'INBOX.Clients' }, { path: 'Archive' }] }
      : sql.includes('nextval') ? { rows: [{ revision: '1', started_at: new Date(0) }] } : { rows: [{ id: 'f' }] });
    const client = {
      usable: true,
      status: vi.fn(async (path) => {
        if (path !== missing) return good;
        throw statusError();
      }),
    };
    const withClient = vi.fn(async (_a, fn) => fn(client));
    const monitor = new FolderStatusMonitor({ withClient, enqueueSync: () => false, broadcast: vi.fn() });
    return { client, withClient, monitor };
  };
  const notFound = () => Object.assign(new Error("Mailbox doesn't exist: INBOX.Clients"), { code: 'NotFound' });

  it('checks the other folders and keeps the account out of backoff when one listed folder does not exist (#958)', async () => {
    vi.useFakeTimers();
    const { client, withClient, monitor } = missingFolderMonitor(notFound);
    const a = { id: 'a', user_id: 'u' };
    await monitor.refresh(a);
    expect(client.status.mock.calls.map(c => c[0])).toEqual(['INBOX', 'INBOX.Clients', 'Archive']);
    expect(monitor.failures.get('a')).toBeUndefined();
    // Checked again on the ordinary interval, every minute, not after a growing backoff.
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(60000);
      await monitor.refresh(a);
    }
    expect(withClient).toHaveBeenCalledTimes(5);
    // The folder's error is recorded on it, which moves its turn to the back of the rotation.
    const recorded = query.mock.calls.filter(([sql, params]) => sql.includes('status_error=$4') && params[1] === 'INBOX.Clients');
    expect(recorded).toHaveLength(5);
    expect(recorded[0][1][3]).toBe("Mailbox doesn't exist: INBOX.Clients");
  });

  it('still backs off when a folder fails any other way', async () => {
    vi.useFakeTimers();
    const { withClient, monitor } = missingFolderMonitor(() => new Error('Command failed'));
    const a = { id: 'a', user_id: 'u' };
    await monitor.refresh(a);
    expect(monitor.failures.get('a')).toBe(1);
    await vi.advanceTimersByTimeAsync(60000);
    await monitor.refresh(a);
    expect(monitor.failures.get('a')).toBe(2);
    await vi.advanceTimersByTimeAsync(60000);
    await monitor.refresh(a); // 120 s after the second failure: not yet due
    expect(withClient).toHaveBeenCalledTimes(2);
  });

  it('still backs off when the INBOX itself is reported missing', async () => {
    const { client, monitor } = missingFolderMonitor(notFound, 'INBOX');
    await monitor.refresh({ id: 'a', user_id: 'u' });
    expect(client.status.mock.calls.map(c => c[0])).toEqual(['INBOX', 'INBOX.Clients', 'Archive']);
    expect(monitor.failures.get('a')).toBe(1);
  });

  it('stops the walk and backs off when the connection is gone, even on a NotFound', async () => {
    const { client, monitor } = missingFolderMonitor(() => { client.usable = false; return notFound(); });
    await monitor.refresh({ id: 'a', user_id: 'u' });
    expect(client.status.mock.calls.map(c => c[0])).toEqual(['INBOX', 'INBOX.Clients']);
    expect(monitor.failures.get('a')).toBe(1);
  });

  it('backs off login failures and does not enqueue work', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    query.mockResolvedValue({ rows: [{ path: 'INBOX' }] });
    const withClient = vi.fn().mockRejectedValue(new Error('offline'));
    const enqueueSync = vi.fn();
    const monitor = new FolderStatusMonitor({ withClient, enqueueSync, broadcast: vi.fn() });
    const a = { id: 'a' };
    await monitor.refresh(a);
    await monitor.refresh(a);
    await vi.advanceTimersByTimeAsync(60000);
    await monitor.refresh(a);
    await vi.advanceTimersByTimeAsync(60000);
    await monitor.refresh(a);
    expect(withClient).toHaveBeenCalledTimes(2);
    expect(enqueueSync).not.toHaveBeenCalled();
  });
});

describe('freshness allowance tracks the rotation the monitor actually performs', () => {
  it('never marks a folder stale before its own rotation could have reached it', () => {
    // The regression this exists to prevent: a fixed 180s allowance against a 16-folder
    // account whose worst-case observation age is 178-181s, which flagged healthy folders as
    // stale and (before the badge fix) rendered a ghost unread badge each time it crossed.
    for (const n of [1, 6, 12, 16, 17, 40, 88]) {
      const rotationMs = Math.max(1, Math.ceil(Math.max(0, n - 1) / (STATUS_FOLDER_BATCH - 1))) * 60000;
      expect(folderStaleMs(n)).toBeGreaterThan(rotationMs);
    }
  });
  it('holds the floor for small accounts and grows past it for large ones', () => {
    expect(folderStaleMs(6)).toBe(STATUS_STALE_MS);
    expect(folderStaleMs(16)).toBe(270000);
    expect(folderStaleMs(17)).toBe(360000);
  });
  it('survives degenerate folder counts rather than producing NaN', () => {
    for (const bad of [undefined, null, 0, -5, NaN, 'many', {}]) {
      expect(folderStaleMs(bad)).toBe(STATUS_STALE_MS);
    }
  });
  it('keeps INBOX on the every-cycle allowance regardless of how many folders exist', () => {
    const row = { path: 'INBOX', server_counts_at: new Date(0), server_total_count: '1', server_unread_count: '0' };
    expect(publicFolderCounts(row, STATUS_STALE_MS + 1, { selectableFolders: 88 }).counts_stale).toBe(true);
    expect(publicFolderCounts(row, STATUS_STALE_MS - 1, { selectableFolders: 88 }).counts_stale).toBe(false);
  });
  it('gives a rotating folder the longer allowance', () => {
    const row = { path: 'Sent', server_counts_at: new Date(0), server_total_count: '1', server_unread_count: '0' };
    expect(publicFolderCounts(row, 200000, { selectableFolders: 16 }).counts_stale).toBe(false);
    expect(publicFolderCounts(row, 200000, { selectableFolders: 6 }).counts_stale).toBe(true);
  });
});
