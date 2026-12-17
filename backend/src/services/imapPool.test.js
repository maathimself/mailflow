// How many IMAP connections does one account open when the pool is stalled?
//
// #474 reports the sequence: body FETCHes time out, and afterwards every other IMAP
// operation on that backend starts failing with "Command failed" — on Gmail accounts as
// well as the Yahoo one, so it is not provider-specific.
//
// The mechanism was in acquirePooledClient. The pool holds POOL_SIZE connections, and a
// caller that found them all busy used to give up waiting after 10 seconds and open a
// connection of its own. Nothing bounded how many callers did that at once, so two
// stalled body fetches were enough to turn every queued operation (mark-read, bulk-read,
// the folder status cycle, pool pre-warm) into its own login.
//
// It now queues instead, which is what Thunderbird, Evolution and offlineimap all do.
// These tests pin the ceiling: no amount of queued work may add a connection.
//
// Connections are counted by construction: ImapFlow is mocked, so one call is one socket.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';

vi.mock('imapflow', () => ({ ImapFlow: vi.fn() }));
vi.mock('./db.js', () => ({ query: vi.fn() }));
vi.mock('./messageParser.js', () => ({ parseMessage: vi.fn(), buildSnippetFromHtml: vi.fn(), snippetFromBody: vi.fn(), decodeMimeWords: vi.fn(), detectBulkFromParsedHeaders: vi.fn(), parseRawHeaders: vi.fn(), enrichParsedMetadata: vi.fn((p) => p) }));
vi.mock('../routes/oauth.js', () => ({ refreshMicrosoftToken: vi.fn(), refreshGoogleToken: vi.fn() }));
vi.mock('./emailSanitizer.js', () => ({ sanitizeEmail: vi.fn() }));
vi.mock('./encryption.js', () => ({ decrypt: vi.fn(() => 'pw') }));
vi.mock('./aiProvider.js', () => ({ getAiStatus: vi.fn(), completeText: vi.fn() }));
vi.mock('./pushNotifications.js', () => ({ sendPushToUser: vi.fn() }));
vi.mock('../utils/redact.js', () => ({ redactEmail: vi.fn(() => 'a***@example.com') }));
vi.mock('./hostValidation.js', () => ({ resolveForConnection: vi.fn(), createPinnedLookup: vi.fn() }));
vi.mock('./connectionPolicy.js', () => ({ getConnectionPolicy: vi.fn() }));
vi.mock('./spamPipeline.js', () => ({ classifyAndTagMessage: vi.fn() }));
vi.mock('./mailAccess.js', () => ({ getAccountAddresses: vi.fn(async () => []) }));

import { acquirePooledClient, releasePooledClient, evictPool, registerPoolSecondaryGate, withFreshClient, isPooledClientDead, hasIdlePooledClient, pooledClientTokenExpired, loginTokenExpiry, POOL_TOKEN_MARGIN_MS, POOL_SIZE, ACQUIRE_TIMEOUT_MS, POOL_REFRESH_TIMEOUT_MS } from './imapManager.js';
import { refreshMicrosoftToken } from '../routes/oauth.js';
import { ImapFlow } from 'imapflow';
import { query } from './db.js';
import { resolveForConnection } from './hostValidation.js';
import { getConnectionPolicy } from './connectionPolicy.js';

const ACCOUNT = {
  id: 'acct-474',
  imap_host: '127.0.0.1',
  imap_port: 1143,
  imap_tls: true,
  imap_skip_tls_verify: false,
  auth_user: 'user',
  auth_pass: 'enc',
};


beforeEach(() => {
  vi.clearAllMocks();
  evictPool(ACCOUNT.id);
  vi.useFakeTimers();
  getConnectionPolicy.mockResolvedValue({ allowPrivateHosts: true, allowInsecureTls: true });
  resolveForConnection.mockResolvedValue({ host: '127.0.0.1', addresses: ['127.0.0.1'], servername: null });
  query.mockResolvedValue({ rows: [] });
  ImapFlow.mockImplementation(function () {
    const client = new EventEmitter();
    client.connect = vi.fn(() => Promise.resolve());
    client.logout = vi.fn(() => Promise.resolve());
    client.close = vi.fn();
    return client;
  });
});

afterEach(() => {
  evictPool(ACCOUNT.id);
  vi.useRealTimers();
});

describe('connection fan-out when the pool is stalled (#474)', () => {
  it('serves queued work from the pool instead of opening a connection each', async () => {
    // Fill the pool: POOL_SIZE slow body fetches that hold their connections.
    const stalled = [];
    for (let i = 0; i < POOL_SIZE; i++) stalled.push(await acquirePooledClient(ACCOUNT));
    expect(ImapFlow).toHaveBeenCalledTimes(POOL_SIZE);

    // Meanwhile the ordinary work of an open mailbox wants connections: marking messages
    // read, a bulk-read, a folder status cycle over several folders, pool pre-warm.
    const WAITING_OPERATIONS = 8;
    const queued = Array.from({ length: WAITING_OPERATIONS }, () => acquirePooledClient(ACCOUNT));
    // Settled up front: these promises are rejected while timers advance, and a rejection
    // with no handler yet attached is reported as an unhandled rejection by the runner.
    const settled = Promise.allSettled(queued);

    // Past the old 10s overflow, where each of these used to open its own login.
    await vi.advanceTimersByTimeAsync(15_000);
    expect(ImapFlow).toHaveBeenCalledTimes(POOL_SIZE);

    // They are queued, not failed, and a released connection is handed to the next one.
    releasePooledClient(ACCOUNT, stalled[0]);
    const served = await queued[0];
    expect(served).toBe(stalled[0]);
    expect(ImapFlow).toHaveBeenCalledTimes(POOL_SIZE);

    releasePooledClient(ACCOUNT, served);
    for (let i = 1; i < stalled.length; i++) releasePooledClient(ACCOUNT, stalled[i]);
    await vi.advanceTimersByTimeAsync(1);
    // Drain whatever is still queued so the test leaves no pending timers.
    await vi.advanceTimersByTimeAsync(ACQUIRE_TIMEOUT_MS + 1000);
    await settled;
  });

  it('holds the ceiling no matter how much work piles up', async () => {
    // The count must track the limit, not demand. A folder status cycle alone queues one
    // per folder, which is what made this a storm rather than a slowdown.
    const stalled = [];
    for (let i = 0; i < POOL_SIZE; i++) stalled.push(await acquirePooledClient(ACCOUNT));

    const queued = Array.from({ length: 25 }, () => acquirePooledClient(ACCOUNT));
    const settled = Promise.allSettled(queued);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(ImapFlow).toHaveBeenCalledTimes(POOL_SIZE);

    // Past the acquire timeout they fail, rather than silently opening sockets. Failing
    // the operation is the honest outcome when an account is genuinely saturated.
    await vi.advanceTimersByTimeAsync(ACQUIRE_TIMEOUT_MS);
    const results = await settled;
    expect(results.every(r => r.status === 'rejected')).toBe(true);
    expect(results[0].reason.poolExhausted).toBe(true);
    expect(ImapFlow).toHaveBeenCalledTimes(POOL_SIZE);

    for (const c of stalled) releasePooledClient(ACCOUNT, c);
  });

  it('never exceeds the ceiling when several callers ask at once', async () => {
    // The grow path checks pool.clients.length, then awaits a token refresh, a host resolve
    // and a connect, and only then pushes. Callers that arrive together all pass the check
    // before any of them has pushed, so the pool can open more than POOL_SIZE sockets. The
    // ceiling is the safety property #474 introduced, so it has to hold under concurrency.
    const asks = Array.from({ length: POOL_SIZE * 3 }, () => acquirePooledClient(ACCOUNT));
    const settled = Promise.allSettled(asks);
    // Let the reservations and connects resolve, then let the surplus give up.
    await vi.advanceTimersByTimeAsync(ACQUIRE_TIMEOUT_MS + 1000);
    const results = await settled;

    expect(ImapFlow.mock.calls.length).toBeLessThanOrEqual(POOL_SIZE);
    // And the ceiling is a real ceiling, not a stall: POOL_SIZE callers were served.
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(POOL_SIZE);
    for (const r of results) if (r.status === 'fulfilled') releasePooledClient(ACCOUNT, r.value);
  });

  it('a failed connect does not leave a reservation that shrinks the pool forever', async () => {
    // The ceiling is enforced by reserving a slot before the awaits. If a reservation
    // outlived a failed connect, every failure would permanently cost the account one
    // connection until restart, and enough failures would wedge the pool at zero.
    ImapFlow.mockImplementationOnce(function () {
      const c = new EventEmitter();
      c.connect = vi.fn(() => Promise.reject(new Error('refused')));
      c.logout = vi.fn(() => Promise.resolve());
      c.close = vi.fn();
      return c;
    });
    await expect(acquirePooledClient(ACCOUNT)).rejects.toThrow();

    // The pool must still be able to open its full complement afterwards.
    const got = [];
    for (let i = 0; i < POOL_SIZE; i++) got.push(await acquirePooledClient(ACCOUNT));
    expect(got).toHaveLength(POOL_SIZE);
    for (const c of got) releasePooledClient(ACCOUNT, c);
  });

  it('releasing a stalled connection lets a waiter reuse it rather than open one', async () => {
    // The control case: when the pool is not stalled the design works, so the fix must
    // preserve this. A released slot is handed straight to a waiter.
    const held = [];
    for (let i = 0; i < POOL_SIZE; i++) held.push(await acquirePooledClient(ACCOUNT));
    expect(ImapFlow).toHaveBeenCalledTimes(POOL_SIZE);

    const queued = acquirePooledClient(ACCOUNT);
    releasePooledClient(ACCOUNT, held[0]);
    const reused = await queued;

    expect(ImapFlow).toHaveBeenCalledTimes(POOL_SIZE);
    expect(reused).toBe(held[0]);

    for (let i = 1; i < held.length; i++) releasePooledClient(ACCOUNT, held[i]);
    releasePooledClient(ACCOUNT, reused);
  });
});

// A reused session keeps the view of its selected mailbox that it had when released, and
// Yahoo does not catch that view up until the client sends a command that lets it: STATUS
// of the selected mailbox returned SELECT-time counts, and a UID STORE naming mail delivered
// since answered OK and changed nothing. The pool NOOPs a reused session before handing it
// out, and a session that cannot answer is closed rather than handed out or pooled again.
describe('refreshing a reused pooled session', () => {
  // Makes an acquired client look like a real ImapFlow session with INBOX selected.
  const selectInbox = (client, noop = vi.fn(async () => true)) => {
    client.mailbox = { path: 'INBOX', exists: 17 };
    client.noop = noop;
    return client;
  };

  it('NOOPs a reused session with a mailbox selected before handing it out', async () => {
    const first = selectInbox(await acquirePooledClient(ACCOUNT));
    releasePooledClient(ACCOUNT, first);

    const again = await acquirePooledClient(ACCOUNT);

    expect(again).toBe(first);
    expect(first.noop).toHaveBeenCalledTimes(1);
    expect(ImapFlow).toHaveBeenCalledTimes(1);   // reuse, not a new login
    releasePooledClient(ACCOUNT, again);
  });

  it('sends nothing for a reused session with no mailbox selected', async () => {
    const first = await acquirePooledClient(ACCOUNT);
    first.mailbox = false;
    first.noop = vi.fn(async () => true);
    releasePooledClient(ACCOUNT, first);

    await acquirePooledClient(ACCOUNT);

    expect(first.noop).not.toHaveBeenCalled();
  });

  it('closes a session whose NOOP fails instead of handing it out, and the next caller gets a new one', async () => {
    const first = selectInbox(await acquirePooledClient(ACCOUNT), vi.fn(async () => false));
    releasePooledClient(ACCOUNT, first);

    await expect(acquirePooledClient(ACCOUNT)).rejects.toThrow(/NOOP/);
    expect(first.close).toHaveBeenCalled();

    const next = await acquirePooledClient(ACCOUNT);
    expect(next).not.toBe(first);
    expect(ImapFlow).toHaveBeenCalledTimes(2);
    releasePooledClient(ACCOUNT, next);
  });

  it('closes a session whose NOOP hangs, since that command is still in flight', async () => {
    const first = selectInbox(await acquirePooledClient(ACCOUNT), vi.fn(() => new Promise(() => {})));
    releasePooledClient(ACCOUNT, first);

    const attempt = acquirePooledClient(ACCOUNT);
    const settled = expect(attempt).rejects.toThrow(/refresh/i);
    await vi.advanceTimersByTimeAsync(POOL_REFRESH_TIMEOUT_MS + 10);
    await settled;
    expect(first.close).toHaveBeenCalled();
  });

  it('also refreshes a session handed to a queued caller', async () => {
    const held = [];
    for (let i = 0; i < POOL_SIZE; i++) held.push(await acquirePooledClient(ACCOUNT));
    selectInbox(held[0]);

    const queued = acquirePooledClient(ACCOUNT);
    releasePooledClient(ACCOUNT, held[0]);
    const got = await queued;

    expect(got).toBe(held[0]);
    expect(held[0].noop).toHaveBeenCalledTimes(1);
    for (const c of [got, ...held.slice(1)]) releasePooledClient(ACCOUNT, c);
  });
});

// Background work (body prefetch) leaves the last idle session to the user's click, which would
// otherwise wait for a fresh login behind the prefetch a list load started.
describe('background acquisitions leave the last idle session to the user', () => {
  const warm = async (n) => {
    const held = [];
    for (let i = 0; i < n; i++) held.push(await acquirePooledClient(ACCOUNT));
    for (const c of held) releasePooledClient(ACCOUNT, c);
    return held;
  };

  it('opens a session of its own while the pool may grow, and the click gets the idle one', async () => {
    const [prewarmed] = await warm(1);
    const prefetch = await acquirePooledClient(ACCOUNT, { background: true });
    expect(prefetch).not.toBe(prewarmed);
    expect(ImapFlow).toHaveBeenCalledTimes(2);
    const click = await acquirePooledClient(ACCOUNT);
    expect(click).toBe(prewarmed);
    expect(ImapFlow).toHaveBeenCalledTimes(2);
  });

  it('takes an idle session when another one stays idle', async () => {
    await warm(2);
    await acquirePooledClient(ACCOUNT, { background: true });
    expect(ImapFlow).toHaveBeenCalledTimes(2);
  });

  it('takes the last idle session at the ceiling rather than wait', async () => {
    const held = [];
    for (let i = 0; i < POOL_SIZE; i++) held.push(await acquirePooledClient(ACCOUNT));
    releasePooledClient(ACCOUNT, held[0]);
    await expect(acquirePooledClient(ACCOUNT, { background: true })).resolves.toBe(held[0]);
    expect(ImapFlow).toHaveBeenCalledTimes(POOL_SIZE);
  });

  it('takes the last idle session while the provider refuses logins, rather than fail', async () => {
    const [prewarmed] = await warm(1);
    registerPoolSecondaryGate({ isBlocked: () => ({ until: Date.now() + 60_000 }) });
    try {
      await expect(acquirePooledClient(ACCOUNT, { background: true })).resolves.toBe(prewarmed);
      expect(ImapFlow).toHaveBeenCalledTimes(1);
    } finally {
      registerPoolSecondaryGate({ isBlocked: () => null });
    }
  });

  it('changes nothing on a provider whose pool holds one session', async () => {
    const yahoo = { ...ACCOUNT, id: 'acct-yahoo', imap_host: 'imap.mail.yahoo.com' };
    try {
      const prewarmed = await acquirePooledClient(yahoo);
      releasePooledClient(yahoo, prewarmed);
      const prefetch = await acquirePooledClient(yahoo, { background: true });
      expect(prefetch).toBe(prewarmed);
      // Busy, so the click queues for it exactly as before; nothing new is opened.
      const click = acquirePooledClient(yahoo);
      releasePooledClient(yahoo, prefetch);
      await expect(click).resolves.toBe(prewarmed);
      expect(ImapFlow).toHaveBeenCalledTimes(1);
    } finally {
      evictPool(yahoo.id);
    }
  });

  it('an ordinary acquisition still takes the last idle session', async () => {
    const [prewarmed] = await warm(1);
    await expect(acquirePooledClient(ACCOUNT)).resolves.toBe(prewarmed);
    expect(ImapFlow).toHaveBeenCalledTimes(1);
  });
});

// #832: a pooled session that died without its 'close' reaching the pool was handed to
// reconcile every hour for three days. Reconcile catches each folder's error itself, so
// withFreshClient never saw a throw to evict it on, and the account took in no mail until a
// restart. The pool now checks a session's own state when handing it out and taking it back.
describe('a dead pooled session is never handed out again (#832)', () => {
  // How imapflow marks a session it can no longer use, without emitting 'close' here.
  const die = (client) => { client.usable = false; client.socket = { destroyed: true }; return client; };

  it('isPooledClientDead reads only explicit signals, so a client without them is live', () => {
    expect(isPooledClientDead({})).toBe(false);
    expect(isPooledClientDead({ usable: true, socket: { destroyed: false } })).toBe(false);
    expect(isPooledClientDead({ usable: false })).toBe(true);
    expect(isPooledClientDead({ isClosed: true })).toBe(true);
    expect(isPooledClientDead({ socket: { destroyed: true } })).toBe(true);
    expect(isPooledClientDead({ states: { LOGOUT: 4 }, state: 4 })).toBe(true);
    expect(isPooledClientDead(null)).toBe(true);
  });

  it('an idle session that died is closed and replaced, not handed out', async () => {
    const first = await acquirePooledClient(ACCOUNT);
    releasePooledClient(ACCOUNT, first);
    die(first);

    const next = await acquirePooledClient(ACCOUNT);

    expect(next).not.toBe(first);
    expect(first.close).toHaveBeenCalled();
    expect(ImapFlow).toHaveBeenCalledTimes(2);
    releasePooledClient(ACCOUNT, next);
  });

  it('work that swallows every error still leaves a dead session out of the pool', async () => {
    let used;
    await withFreshClient(ACCOUNT, async (client) => {
      used = client;
      die(client);
      for (const folder of ['INBOX', 'Archive', 'Junk']) {
        try { throw new Error(`Connection not available: ${folder}`); } catch { /* per-folder skip */ }
      }
    });
    expect(used.close).toHaveBeenCalled();

    let second;
    await withFreshClient(ACCOUNT, async (client) => { second = client; });
    expect(second).not.toBe(used);
    expect(ImapFlow).toHaveBeenCalledTimes(2);
  });

  it('a live session goes back to the pool and is reused', async () => {
    let first;
    let second;
    await withFreshClient(ACCOUNT, async (client) => { first = client; });
    await withFreshClient(ACCOUNT, async (client) => { second = client; });
    expect(second).toBe(first);
    expect(first.close).not.toHaveBeenCalled();
    expect(ImapFlow).toHaveBeenCalledTimes(1);
  });

  it('a session released dead frees its slot: the next caller gets a new one, not the dead one', async () => {
    const held = [];
    for (let i = 0; i < POOL_SIZE; i++) held.push(await acquirePooledClient(ACCOUNT));
    die(held[0]);
    releasePooledClient(ACCOUNT, held[0]);

    const next = await acquirePooledClient(ACCOUNT);

    expect(next).not.toBe(held[0]);
    expect(held[0].close).toHaveBeenCalled();
    expect(ImapFlow).toHaveBeenCalledTimes(POOL_SIZE + 1);
    for (const c of [next, ...held.slice(1)]) releasePooledClient(ACCOUNT, c);
  });
});

// Exchange Online ends a session when the token it logged in with expires, so a pooled session on
// a Microsoft account must not outlive it: once an hour the folder-status pass was handed one the
// server had just ended, and failed with "Connection not available".
describe('a pooled Microsoft session is retired before its login token expires', () => {
  const MS = { ...ACCOUNT, id: 'acct-ms', oauth_provider: 'microsoft', oauth_access_token: 'enc' };
  const GMAIL = { ...ACCOUNT, id: 'acct-gm', oauth_provider: 'google', oauth_access_token: 'enc' };
  const inMinutes = (m) => new Date(Date.now() + m * 60_000).toISOString();
  afterEach(() => { evictPool(MS.id); evictPool(GMAIL.id); });

  it('only a Microsoft login with a known expiry, outside the margin, is stamped', () => {
    const at = '2026-12-16T12:00:00Z';
    const before = Date.parse(at) - 30 * 60_000;
    expect(loginTokenExpiry({ oauth_provider: 'microsoft', oauth_token_expiry: at }, before)).toBe(Date.parse(at));
    expect(loginTokenExpiry({ oauth_provider: 'google', oauth_token_expiry: at }, before)).toBeNull();
    expect(loginTokenExpiry({ oauth_provider: 'microsoft', oauth_token_expiry: null }, before)).toBeNull();
    expect(loginTokenExpiry({ oauth_provider: 'microsoft', oauth_token_expiry: 'not a date' }, before)).toBeNull();
    expect(loginTokenExpiry({}, before)).toBeNull();
    // A token in its last minute (its refresh failed) is not stamped, or every request would log in.
    expect(loginTokenExpiry({ oauth_provider: 'microsoft', oauth_token_expiry: at }, Date.parse(at) - 30_000)).toBeNull();
  });

  it('counts a session as expired from a minute before its token expires', () => {
    const expiry = 1_000_000_000;
    const client = { mfLoginTokenExpiry: expiry };
    expect(pooledClientTokenExpired(client, expiry - POOL_TOKEN_MARGIN_MS - 1)).toBe(false);
    expect(pooledClientTokenExpired(client, expiry - POOL_TOKEN_MARGIN_MS)).toBe(true);
    expect(pooledClientTokenExpired({}, expiry)).toBe(false);
    // Not dead: it still works, and reconcile must not give up its folders over it.
    expect(isPooledClientDead({ mfLoginTokenExpiry: Date.now() - 1 })).toBe(false);
  });

  it('reuses the session while its token lasts, then logs in again with the refreshed one', async () => {
    const account = { ...MS, oauth_token_expiry: inMinutes(60) };
    const first = await acquirePooledClient(account);
    expect(first.mfLoginTokenExpiry).toBe(Date.parse(account.oauth_token_expiry));
    releasePooledClient(account, first);

    vi.advanceTimersByTime(50 * 60_000);
    const same = await acquirePooledClient(account);
    expect(same).toBe(first);
    releasePooledClient(account, same);
    expect(ImapFlow).toHaveBeenCalledTimes(1);

    // Four minutes left: the refresh window (5 min) has opened, and the session is a minute
    // from being retired. Past that minute it is closed and replaced with a fresh login.
    const refreshed = inMinutes(65);
    refreshMicrosoftToken.mockResolvedValue({ oauth_access_token: 'enc2', oauth_token_expiry: refreshed });
    vi.advanceTimersByTime(9 * 60_000 + 30_000);
    const next = await acquirePooledClient(account);
    expect(next).not.toBe(first);
    expect(first.close).toHaveBeenCalled();
    expect(next.mfLoginTokenExpiry).toBe(Date.parse(refreshed));
    expect(ImapFlow).toHaveBeenCalledTimes(2);
    releasePooledClient(account, next);
  });

  it('a session in use when its token runs out goes back to the pool and is retired by the next acquisition', async () => {
    const account = { ...MS, oauth_token_expiry: inMinutes(10) };
    const client = await acquirePooledClient(account);
    vi.advanceTimersByTime(9 * 60_000 + 30_000);
    releasePooledClient(account, client);
    expect(client.close).not.toHaveBeenCalled();
    refreshMicrosoftToken.mockResolvedValue({ oauth_access_token: 'enc2', oauth_token_expiry: inMinutes(60) });
    const next = await acquirePooledClient(account);
    expect(next).not.toBe(client);
    expect(client.close).toHaveBeenCalled();
    releasePooledClient(account, next);
  });

  it('a queued request takes a session whose token is running out rather than wait for one', async () => {
    const account = { ...MS, oauth_token_expiry: inMinutes(10) };
    const held = [];
    for (let i = 0; i < POOL_SIZE; i++) held.push(await acquirePooledClient(account));
    vi.advanceTimersByTime(9 * 60_000 + 30_000);
    const queued = acquirePooledClient(account);
    await vi.advanceTimersByTimeAsync(0);
    releasePooledClient(account, held[0]);
    await expect(queued).resolves.toBe(held[0]);
    expect(held[0].close).not.toHaveBeenCalled();
    expect(ImapFlow).toHaveBeenCalledTimes(POOL_SIZE);
    for (const c of held) releasePooledClient(account, c);
  });

  it('keeps a session whose token is running out while the provider refuses new logins', async () => {
    const account = { ...MS, oauth_token_expiry: inMinutes(10) };
    const first = await acquirePooledClient(account);
    releasePooledClient(account, first);
    vi.advanceTimersByTime(9 * 60_000 + 30_000);
    registerPoolSecondaryGate({ isBlocked: () => ({ until: Date.now() + 60_000 }) });
    try {
      await expect(acquirePooledClient(account)).resolves.toBe(first);
      expect(first.close).not.toHaveBeenCalled();
    } finally {
      registerPoolSecondaryGate({ isBlocked: () => null });
    }
    releasePooledClient(account, first);
  });

  it('an expired session does not count as idle for the cooldown check', async () => {
    const pools = new Map([['acct', { clients: [{ usable: true, mfLoginTokenExpiry: Date.now() + 30_000 }], inUse: new Set() }]]);
    expect(hasIdlePooledClient(pools, 'acct')).toBe(false);
    pools.get('acct').clients.push({ usable: true });
    expect(hasIdlePooledClient(pools, 'acct')).toBe(true);
  });

  it('leaves a Gmail session alone however old its token', async () => {
    const account = { ...GMAIL, oauth_token_expiry: inMinutes(60) };
    const first = await acquirePooledClient(account);
    expect(first.mfLoginTokenExpiry).toBeUndefined();
    releasePooledClient(account, first);
    vi.advanceTimersByTime(120 * 60_000);
    const again = await acquirePooledClient(account);
    expect(again).toBe(first);
    releasePooledClient(account, again);
  });
});
