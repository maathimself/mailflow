import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('imapflow', () => ({ ImapFlow: vi.fn() }));
vi.mock('./db.js', () => ({ query: vi.fn() }));
vi.mock('./messageParser.js', () => ({ parseMessage: vi.fn(), parseMailboxList: vi.fn(() => [{ name: 'Hidden', email: 'hidden@example.test' }]), buildSnippetFromHtml: vi.fn(), snippetFromBody: vi.fn(), decodeMimeWords: vi.fn(), detectBulkFromParsedHeaders: vi.fn(), parseRawHeaders: vi.fn(), enrichParsedMetadata: vi.fn((parsed) => parsed), MAX_HEADER_FIELD: 500 }));
vi.mock('../routes/oauth.js', () => ({ refreshMicrosoftToken: vi.fn(), refreshGoogleToken: vi.fn() }));
vi.mock('./emailSanitizer.js', () => ({ sanitizeEmail: vi.fn() }));
vi.mock('./encryption.js', () => ({ decrypt: vi.fn() }));
vi.mock('./aiProvider.js', () => ({ getAiStatus: vi.fn(), completeText: vi.fn() }));
vi.mock('./pushNotifications.js', () => ({ sendPushToUser: vi.fn() }));
vi.mock('../utils/redact.js', () => ({ redactEmail: vi.fn() }));
vi.mock('./hostValidation.js', () => ({ resolveForConnection: vi.fn(), createPinnedLookup: vi.fn() }));
vi.mock('./connectionPolicy.js', () => ({ getConnectionPolicy: vi.fn() }));
vi.mock('./spamPipeline.js', () => ({ classifyAndTagMessage: vi.fn() }));
vi.mock('./mailAccess.js', () => ({ getAccountAddresses: vi.fn(async () => []) }));

import { ImapManager, PREFETCH_MAX_CONSECUTIVE_ERRORS, INLINE_IMAGE_REPEAT_BUDGET, hasIdlePooledClient, shouldPrewarmPool, acquirePooledClient, releasePooledClient, MIN_SYNC_INTERVAL_MS, AUTO_IDLE_DELAY_MS, countMissingInboxCopies, fetchBackfillBatch, providerProfile, makeClientCfg, relocateExemptGuard, insertCopiedSibling, rollbackCopiedMessageOnInsertFailure, deleteMessageCopyRow, emitSectionsChanged, ensureMailbox, createdPathFor, createKeyedSemaphore, isConnectionRefusal, connectCooldownMs, effectiveSyncIntervalMs, folderSyncDue, planModseqSync, connectStaggerFor, walkStructure, extractBodyFromMsg, attachmentsFromStructure, contentLocationFromMimeHeader, bodyFallbackApplies, parsePersistentCap, resolvePersistentCap, persistentEligible, shouldRetryIPv4, classifyMoveBySearch, pairMovedCopies, computeThreadId, noteDraftsChanged } from './imapManager.js';
import { pluginRegistry } from '../plugins/registry.js';
import { PROVIDERS } from './providers.js';
import { ensureFreshToken, clearChangedSinceIgnored, isServerLimitFailure } from './imapManager.js';
import { fetchSnippetBatch, structureParts } from './imapManager.js';
import { withFreshClient } from './imapManager.js';
import { clearCarries, hasCarries, rememberDroppedRows } from './movedRowCarry.js';
import { clearRefreshFailure, noteFreshToken, noteRefreshFailure, refreshFailureFor } from './accountErrorCode.js';
import { refreshMicrosoftToken } from '../routes/oauth.js';
import { EventEmitter } from 'node:events';
import { ImapFlow } from 'imapflow';
import { query } from './db.js';
import { resolveForConnection } from './hostValidation.js';
import { getConnectionPolicy } from './connectionPolicy.js';
import { invalidateGtdConfigCache } from '../plugins/gtd/gtdConfig.js';
import { parseMessage, decodeMimeWords } from './messageParser.js';
import { classifyAndTagMessage } from './spamPipeline.js';
import { getAccountAddresses } from './mailAccess.js';

const account = (imap_host, oauth_provider = null) => ({ imap_host, oauth_provider });

const resolved = { host: '127.0.0.1', servername: null };
const baseAccount = { imap_host: '127.0.0.1', imap_port: 1143, imap_tls: true, imap_skip_tls_verify: false, auth_user: 'user', auth_pass: 'enc' };

describe('live reply draft lookup', () => {
  it('confirms only the selected UID over an idle pooled connection without another login or search', async () => {
    const account = { ...baseAccount, id: 'reply-confirm-pooled', user_id: 'user-1', email_address: 'me@example.test' };
    const client = Object.assign(new EventEmitter(), { usable: true, connect: vi.fn().mockResolvedValue(),
      close: vi.fn(), logout: vi.fn().mockResolvedValue(), noop: vi.fn().mockResolvedValue(), search: vi.fn() });
    ImapFlow.mockImplementation(function () { return client; });
    getConnectionPolicy.mockResolvedValue({ allowPrivateHosts: true, allowInsecureTls: true });
    resolveForConnection.mockResolvedValue({ host: '127.0.0.1', addresses: ['127.0.0.1'], servername: null });
    query.mockReset().mockResolvedValue({ rows: [account] });
    const pooled = await acquirePooledClient(account);
    releasePooledClient(account, pooled);
    const manager = Object.create(ImapManager.prototype);
    const expected = { folder: 'Drafts', uid: 17, message_id: '<reply@test>' };
    manager._ingestDraftUidWithClient = vi.fn().mockResolvedValue(expected);
    const logins = ImapFlow.mock.calls.length;
    expect(await manager.confirmReplyDraft(account, expected)).toEqual(expected);
    expect(manager._ingestDraftUidWithClient).toHaveBeenCalledWith(account, 'Drafts', 17, pooled);
    expect(client.search).not.toHaveBeenCalled();
    expect(ImapFlow.mock.calls.length).toBe(logins);
  });

  it('preserves saved reply References and attachment presence', async () => {
    query.mockReset().mockResolvedValue({ rows: [] });
    const manager = Object.create(ImapManager.prototype);
    await manager.upsertDraftMessageRecord({ id: 'account-a' }, 'Drafts', 42, {
      messageId: '<draft@example.test>', references: '<parent@example.test>',
      threadId: '<parent@example.test>', hasAttachments: true,
    });
    const [sql, values] = query.mock.calls.at(-1);
    expect(sql).toContain('thread_references');
    expect(values).toContain('<parent@example.test>');
    expect(values).toContain(true);
  });

  it('refuses another fresh login during cooldown and releases the lookup slot', async () => {
    const manager = Object.create(ImapManager.prototype);
    manager._replyDraftSem = createKeyedSemaphore(1);
    manager._replyDraftQueries = new Map();
    manager._connectCooldown = new Map();
    manager._secondaryCooldown = new Map([['account-a', { until: Date.now() + 30000, failures: 1 }]]);
    await expect(manager.findReplyDrafts({ id: 'account-a' }, ['Drafts'], ['<parent@example.test>']))
      .rejects.toMatchObject({ providerRefusing: true });
    expect(manager._replyDraftSem.activeCount('account-a')).toBe(0);
  });

  it('waits for the normalized provider-host budget before starting another login', async () => {
    const manager = Object.create(ImapManager.prototype);
    manager._replyDraftSem = createKeyedSemaphore(1);
    manager._replyDraftQueries = new Map();
    manager._connectCooldown = new Map(); manager._secondaryCooldown = new Map();
    manager._bgConnSem = { acquire: vi.fn().mockRejectedValue(new Error('budget busy')), release: vi.fn() };
    ImapFlow.mockClear();
    await expect(manager.findReplyDrafts({ id: 'account-budget', imap_host: 'IMAP.Example.TEST' },
      ['Drafts'], ['<parent@example.test>'])).rejects.toThrow('budget busy');
    expect(manager._bgConnSem.acquire).toHaveBeenCalledWith('imap.example.test', { timeoutMs: 30000 });
    expect(manager._bgConnSem.release).not.toHaveBeenCalled();
    expect(ImapFlow).not.toHaveBeenCalled();
    expect(manager._replyDraftSem.activeCount('account-budget')).toBe(0);
    expect(manager._replyDraftQueries.size).toBe(0);
  });

  it.each([false, true])('releases the provider-host budget when lookup fails=%s', async fails => {
    const account = { id: 'account-budget-release', user_id: 'user-1', imap_host: 'imap.example.test',
      imap_port: 993, imap_tls: true, auth_user: 'me', auth_pass: 'enc' };
    const manager = Object.create(ImapManager.prototype);
    manager._replyDraftSem = createKeyedSemaphore(1); manager._replyDraftQueries = new Map();
    manager._connectCooldown = new Map(); manager._secondaryCooldown = new Map();
    manager._bgConnSem = createKeyedSemaphore(2);
    const client = Object.assign(new EventEmitter(), { usable: true,
      connect: vi.fn().mockResolvedValue(), close: vi.fn() });
    ImapFlow.mockImplementation(function () { return client; });
    getConnectionPolicy.mockResolvedValue({ allowPrivateHosts: true, allowInsecureTls: true });
    resolveForConnection.mockResolvedValue({ host: '127.0.0.1', addresses: ['127.0.0.1'], servername: null });
    manager._findReplyDraftsWithClient = vi.fn(async () => {
      expect(manager._bgConnSem.activeCount('imap.example.test')).toBe(1);
      if (fails) throw new Error('search incomplete');
      return [];
    });
    const result = manager.findReplyDrafts(account, ['Drafts'], ['<parent@example.test>']);
    if (fails) await expect(result).rejects.toThrow('search incomplete');
    else expect(await result).toEqual([]);
    expect(manager._bgConnSem.activeCount('imap.example.test')).toBe(0);
    expect(manager._replyDraftSem.activeCount(account.id)).toBe(0);
    expect(client.close).toHaveBeenCalledOnce();
  });

  it('uses current headers and structure, replacing stale cache metadata for a reused UID', async () => {
    const release = vi.fn();
    const client = { getMailboxLock: vi.fn().mockResolvedValue({ release }), mailbox: { uidValidity: 9n },
      fetch: vi.fn(async function* () { yield { uid: 1, headers: Buffer.from('Message-ID: <new@example.test>\r\n'), bodyStructure: { type: 'text/plain' } }; }) };
    parseMessage.mockResolvedValueOnce({ messageId: '<new@example.test>', fromEmail: 'me@example.test',
      to: [], cc: [], inReplyTo: '<parent@example.test>', references: '<parent@example.test>',
      parsedHeaders: { 'message-id': '<new@example.test>', bcc: 'Hidden <hidden@example.test>' }, hasAttachments: false });
    query.mockReset().mockResolvedValue({ rows: [{ id: 'row-1' }] });
    const manager = Object.create(ImapManager.prototype);
    const result = await manager._ingestDraftUidWithClient({ id: 'account-a' }, 'Drafts', 1, client);
    expect(result).toMatchObject({ id: 'row-1', message_id: '<new@example.test>',
      bcc_addresses: [{ name: 'Hidden', email: 'hidden@example.test' }], uid_validity: '9', attachments_complete: true });
    const [sql] = query.mock.calls.find(([text]) => text.includes('INSERT INTO messages'));
    expect(sql).toContain('bcc_addresses = EXCLUDED.bcc_addresses');
    expect(release).toHaveBeenCalledOnce();
  });

  it('computes the canonical thread from known ancestors during partial ingestion', async () => {
    const manager = Object.create(ImapManager.prototype);
    parseMessage.mockResolvedValueOnce({ messageId: '<draft@example.test>', fromEmail: 'me@example.test',
      to: [], cc: [], inReplyTo: '<known@example.test>', references: '<known@example.test>', parsedHeaders: {} });
    query.mockReset().mockImplementation(async sql => sql.includes('SELECT message_id, thread_id')
      ? { rows: [{ message_id: '<known@example.test>', thread_id: '<canonical@example.test>' }] }
      : { rows: [{ id: 'row-1', thread_id: '<canonical@example.test>' }] });
    const result = await manager._ingestDraftUidWithClient({ id: 'account-a', email_address: 'me@example.test' }, 'Drafts', 1,
      { mailbox: { uidValidity: 9n } }, { headers: Buffer.from('headers'), bodyStructure: { type: 'text/plain' } });
    expect(result.thread_id).toBe('<canonical@example.test>');
    const [, values] = query.mock.calls.find(([sql]) => sql.includes('INSERT INTO messages'));
    expect(values[12]).toBe('<canonical@example.test>');
  });

  it('returns the effective persisted thread root when a synced root is retained', async () => {
    const manager = Object.create(ImapManager.prototype);
    parseMessage.mockResolvedValueOnce({ messageId: '<draft@example.test>', to: [], cc: [],
      references: '<known@example.test>', parsedHeaders: {} });
    query.mockReset().mockImplementation(async sql => sql.includes('SELECT message_id, thread_id')
      ? { rows: [{ message_id: '<known@example.test>', thread_id: '<computed@example.test>' }] }
      : { rows: [{ id: 'row-1', thread_id: '<retained@example.test>' }] });
    const result = await manager._ingestDraftUidWithClient({ id: 'account-a' }, 'Drafts', 1,
      { mailbox: { uidValidity: 9n } }, { headers: Buffer.from('headers'), bodyStructure: { type: 'text/plain' } });
    expect(result.thread_id).toBe('<retained@example.test>');
  });

  it('does not ingest incomplete live headers or structure', async () => {
    const release = vi.fn();
    const client = { getMailboxLock: vi.fn().mockResolvedValue({ release }),
      fetch: vi.fn(async function* () { yield { uid: 1 }; }) };
    const manager = Object.create(ImapManager.prototype);
    await expect(manager._ingestDraftUidWithClient({ id: 'account-a' }, 'Drafts', 1, client))
      .rejects.toThrow('Incomplete reply draft');
    expect(release).toHaveBeenCalledOnce();
  });
});

// ── providerProfile — host detection ─────────────────────────────────────────

describe('providerProfile — host detection', () => {
  it.each([
    ['imap.gmail.com'],
    ['imap.googlemail.com'],
    ['smtp.gmail.com'],
  ])('detects google for %s', host => {
    expect(providerProfile(account(host)).pushesFlags).toBe(false);
    expect(providerProfile(account(host)).speculativeFetch).toBe(false);
    expect(providerProfile(account(host)).snippetIndex).toBe(false);
    // Gmail's 15-session limit: a pool of two, and folder status and the staleness probe ride it.
    expect(providerProfile(account(host)).poolSize).toBe(2);
    expect(providerProfile(account(host)).secondaryOverPool).toBe(true);
  });

  it.each([
    ['imap.mail.yahoo.com'],
    ['imap.ymail.com'],
    ['smtp.mail.yahoo.com'],
  ])('detects yahoo for %s', host => {
    expect(providerProfile(account(host)).speculativeFetch).toBe(false);
    expect(providerProfile(account(host)).pushesFlags).toBe(true);
    expect(providerProfile(account(host)).snippetIndex).toBe(true);
    // Round 5 (#474): periodic secondary work rides the pool instead of fresh logins.
    expect(providerProfile(account(host)).secondaryOverPool).toBe(true);
  });

  it.each([
    ['imap.zoho.com'],
    ['imappro.zoho.com'],
    ['imap.zoho.eu'],
    ['imappro.zoho.in'],
    ['imap.zoho.com.au'],
    ['imap.zohocloud.ca'],
  ])('detects zoho for %s, with its session budget', host => {
    const profile = providerProfile(account(host));
    expect(profile).toBe(PROVIDERS.zoho);
    // Zoho allows about three sessions at once: one pooled session the periodic work shares,
    // no pre-warm. Everything else as generic.
    expect(profile).toEqual({ ...PROVIDERS.generic, poolSize: 1, poolPrewarm: false, secondaryOverPool: true });
  });

  it.each([
    ['zoho.example.org'],
    ['mail.notzoho.com'],
    ['imap.zoho.com.example.net'],
  ])('does not take %s for zoho', host => {
    expect(providerProfile(account(host))).toBe(PROVIDERS.generic);
  });

  it.each([
    ['imap.mail.me.com'],
    ['imap.icloud.com'],
    ['imap.apple.com'],
  ])('detects apple for %s', host => {
    expect(providerProfile(account(host)).speculativeFetch).toBe(true);
    expect(providerProfile(account(host)).batchSize).toBe(200);
  });

  it.each([
    ['outlook.office365.com'],
    ['imap.hotmail.com'],
    ['imap.live.com'],
  ])('detects microsoft for %s', host => {
    expect(providerProfile(account(host)).speculativeFetch).toBe(true);
    expect(providerProfile(account(host)).pushesFlags).toBe(true);
  });

  it.each([
    ['imap.purelymail.com'],
    ['mail.purelymail.com'],
  ])('detects purelymail (IDLE-based profile) for %s', host => {
    const p = providerProfile(account(host));
    // IDLE-first with an aggressive keepalive: one long-lived IDLE connection pushes new
    // mail, re-issued every 4 min so it never goes deaf; the periodic tick is a light
    // backstop. Body work stays conservative (no snippet indexing / speculative fetch,
    // user body fetches bypass the pool) — see PROVIDERS.purelymail.
    expect(p.snippetIndex).toBe(false);
    expect(p.speculativeFetch).toBe(false);
    expect(p.preferFreshBodyFetch).toBe(true);
    expect(p.freshInboxSync).toBe(false);
    expect(p.autoBackfillExistingOnConnect).toBe(false);
    expect(p.usesIdle).toBe(true);
    expect(p.idleKeepaliveMs).toBe(4 * 60 * 1000);
    expect(p.pushesFlags).toBe(false);
    expect(p.maxSyncIntervalMs).toBe(120000);
    expect(p.flagPollEveryTicks).toBe(6);
    expect(p.prefetchNewBodies).toBe(true);
    expect(p.prefetchNewBodiesLimit).toBe(1);
  });

  it.each([
    ['imap.fastmail.com'],
    ['imap.protonmail.com'],
  ])('falls back to generic for unknown host %s', host => {
    const p = providerProfile(account(host));
    expect(p.speculativeFetch).toBe(true);
    expect(p.pushesFlags).toBe(true);
    expect(p.snippetIndex).toBe(true);
  });

  it.each([
    ['acme.com'],
    ['olive.com'],
    ['snapple.com'],
    ['webgmail.ru'],
  ])('does not false-positive on %s', host => {
    expect(providerProfile(account(host))).toBe(providerProfile(account('generic.example.com')));
  });
});

// ── providerProfile — oauth_provider detection ────────────────────────────────

describe('providerProfile — oauth_provider fallback', () => {
  it('detects microsoft via oauth_provider (only supported OAuth flow)', () => {
    expect(providerProfile(account('', 'microsoft')).pushesFlags).toBe(true);
  });

  it('does not detect google via oauth_provider alone — host-based only', () => {
    expect(providerProfile(account('', 'google'))).toBe(providerProfile(account('generic.example.com')));
  });
});

// ── providerProfile — skipFolderPatterns ─────────────────────────────────────

describe('providerProfile — skipFolderPatterns', () => {
  it('google skips All Mail, Starred, Important', () => {
    const { skipFolderPatterns } = providerProfile(account('imap.gmail.com'));
    expect(skipFolderPatterns.some(p => '[Gmail]/All Mail'.toLowerCase().includes(p))).toBe(true);
    expect(skipFolderPatterns.some(p => '[Gmail]/Starred'.toLowerCase().includes(p))).toBe(true);
    expect(skipFolderPatterns.some(p => '[Gmail]/Important'.toLowerCase().includes(p))).toBe(true);
  });

  it('yahoo has no skip patterns', () => {
    expect(providerProfile(account('imap.mail.yahoo.com')).skipFolderPatterns).toHaveLength(0);
  });

  it('generic has no skip patterns', () => {
    // Use a genuinely-unknown host — purelymail.com now routes to its own profile.
    expect(providerProfile(account('imap.fastmail.com')).skipFolderPatterns).toHaveLength(0);
  });
});

// ── providerProfile — robustness ──────────────────────────────────────────────

describe('providerProfile — robustness', () => {
  it('handles null imap_host gracefully', () => {
    expect(() => providerProfile({ imap_host: null, oauth_provider: null })).not.toThrow();
  });

  it('handles missing fields gracefully', () => {
    expect(() => providerProfile({})).not.toThrow();
  });

  it('is case-insensitive for host matching', () => {
    expect(providerProfile(account('IMAP.GMAIL.COM')).pushesFlags).toBe(false);
  });
});

// ── relocateExemptGuard — move-detector exemption ────────────────────────────

describe('relocateExemptGuard — label folder relocate exemption', () => {
  it('is a no-op when no label plugin contributes folders', () => {
    const guard = relocateExemptGuard([], 5);
    expect(guard.clause).toBe('');
    expect(guard.params).toEqual([]);
  });

  it('binds the exempt folders as a single array param', () => {
    const guard = relocateExemptGuard(['Todo', 'Watch'], 5);
    expect(guard.params).toEqual([['Todo', 'Watch']]);
  });

  it('exempts both the target folder ($1) and the row current folder', () => {
    const { clause } = relocateExemptGuard(['Todo'], 5);
    // Target folder being synced ($1) must not be relocated INTO an exempt label folder…
    expect(clause).toContain('$1 <> ALL($5::text[])');
    // …and a row already living in an exempt label folder must not be relocated OUT of it.
    expect(clause).toContain('folder <> ALL($5::text[])');
  });

  it('uses the supplied positional bind index', () => {
    const { clause } = relocateExemptGuard(['Todo'], 7);
    expect(clause).toContain('$7::text[]');
    expect(clause).not.toContain('$5');
  });
});

// ── makeClientCfg — auto-IDLE arming ─────────────────────────────────────────
//
// Regression cover for the bug where IDLE never started on ANY account. ImapFlow arms IDLE
// only after autoIdleDelay of quiet; its default is 15000ms, which is exactly the fastest sync
// interval the settings UI offers. A 15s tick left the connection quiet for ~14.9s and cleared
// the arming timer ~100ms before it fired, so every provider silently degraded to polling.
// The first test is the one that matters: it fails if those two values are ever equal again.

describe('makeClientCfg — broken-IMAP4rev2 opt-out (#472)', () => {
  // Strato ENABLEs IMAP4rev2 despite not advertising it, then answers UID SEARCH ALL
  // with an empty ESEARCH — poisoning reconcile, the integrity pass, and backfill's
  // server view. Verified by the reporter's raw traces: without the ENABLE, classic
  // SEARCH returns every UID.
  it('disables the IMAP4rev2 ENABLE for Strato on every connection kind', () => {
    const strato = { ...baseAccount, imap_host: 'imap.strato.de' };
    expect(providerProfile(strato).disableIMAP4rev2).toBe(true);
    expect(makeClientCfg(strato, resolved, { enableIdle: true }).disableIMAP4rev2).toBe(true);
    expect(makeClientCfg(strato, resolved, { enableIdle: false }).disableIMAP4rev2).toBe(true);
  });

  it('leaves every other provider on full IMAP4rev2', () => {
    for (const host of ['imap.example.com', 'imap.gmail.com', 'imap.purelymail.com']) {
      const acct = { ...baseAccount, imap_host: host };
      expect(makeClientCfg(acct, resolved, { enableIdle: false }).disableIMAP4rev2).toBeUndefined();
    }
  });
});

describe('makeClientCfg — auto-IDLE arming', () => {
  it('arms IDLE strictly faster than the fastest possible sync tick', () => {
    // The invariant. If this fails, IDLE cannot start before the next tick interrupts it.
    expect(AUTO_IDLE_DELAY_MS).toBeLessThan(MIN_SYNC_INTERVAL_MS);
  });

  it('leaves enough delay not to inject IDLE between one sync\'s own commands', () => {
    // The opposite failure: too small a value means every command is followed by an IDLE the
    // next command must break, costing two extra round trips each time.
    expect(AUTO_IDLE_DELAY_MS).toBeGreaterThanOrEqual(1000);
  });

  it('sets autoIdleDelay whenever IDLE is enabled', () => {
    const cfg = makeClientCfg(baseAccount, resolved, { enableIdle: true });
    expect(cfg.autoIdleDelay).toBe(AUTO_IDLE_DELAY_MS);
  });

  it('does not set autoIdleDelay on non-IDLE connections (pool/backfill clients)', () => {
    const cfg = makeClientCfg(baseAccount, resolved, { enableIdle: false });
    expect(cfg.autoIdleDelay).toBeUndefined();
  });

  it('sets autoIdleDelay independently of idleKeepaliveMs', () => {
    // maxIdleTime governs how long an IDLE lasts; autoIdleDelay governs whether it starts.
    // Conflating the two is what let this bug survive the PurelyMail IDLE work.
    const cfg = makeClientCfg(baseAccount, resolved, { enableIdle: true, idleKeepaliveMs: 4 * 60 * 1000 });
    expect(cfg.maxIdleTime).toBe(4 * 60 * 1000);
    expect(cfg.autoIdleDelay).toBe(AUTO_IDLE_DELAY_MS);
  });
});

// ── makeClientCfg — TLS enforcement ──────────────────────────────────────────

describe('makeClientCfg — TLS enforcement', () => {
  it('throws for plain-text IMAP when allowInsecureTls is false', () => {
    expect(() =>
      makeClientCfg({ ...baseAccount, imap_tls: false }, resolved, { policy: { allowInsecureTls: false } })
    ).toThrow(/plain-text IMAP/i);
  });

  it('throws for plain-text IMAP when policy is empty (default)', () => {
    expect(() =>
      makeClientCfg({ ...baseAccount, imap_tls: false }, resolved)
    ).toThrow(/plain-text IMAP/i);
  });

  it('does not throw for plain-text IMAP when allowInsecureTls is true', () => {
    expect(() =>
      makeClientCfg({ ...baseAccount, imap_tls: false }, resolved, { policy: { allowInsecureTls: true } })
    ).not.toThrow();
  });

  it('does not throw for TLS IMAP regardless of allowInsecureTls', () => {
    expect(() =>
      makeClientCfg({ ...baseAccount, imap_tls: true }, resolved, { policy: { allowInsecureTls: false } })
    ).not.toThrow();
    expect(() =>
      makeClientCfg({ ...baseAccount, imap_tls: true }, resolved, { policy: { allowInsecureTls: true } })
    ).not.toThrow();
  });
});

// ── makeClientCfg — rejectUnauthorized ───────────────────────────────────────

describe('makeClientCfg — rejectUnauthorized', () => {
  it('sets rejectUnauthorized true by default (no policy)', () => {
    const cfg = makeClientCfg(baseAccount, resolved);
    expect(cfg.tls.rejectUnauthorized).toBe(true);
  });

  it('sets rejectUnauthorized true when allowInsecureTls is false even if skip_tls_verify is set', () => {
    const cfg = makeClientCfg(
      { ...baseAccount, imap_skip_tls_verify: true },
      resolved,
      { policy: { allowInsecureTls: false } }
    );
    expect(cfg.tls.rejectUnauthorized).toBe(true);
  });

  it('sets rejectUnauthorized false when allowInsecureTls is true and imap_skip_tls_verify is true', () => {
    const cfg = makeClientCfg(
      { ...baseAccount, imap_skip_tls_verify: true },
      resolved,
      { policy: { allowInsecureTls: true } }
    );
    expect(cfg.tls.rejectUnauthorized).toBe(false);
  });

  it('sets rejectUnauthorized true when allowInsecureTls is true but imap_skip_tls_verify is false', () => {
    const cfg = makeClientCfg(
      { ...baseAccount, imap_skip_tls_verify: false },
      resolved,
      { policy: { allowInsecureTls: true } }
    );
    expect(cfg.tls.rejectUnauthorized).toBe(true);
  });

  it('sets servername from resolved when present', () => {
    const cfg = makeClientCfg(baseAccount, { host: '142.250.80.46', servername: 'imap.gmail.com' });
    expect(cfg.tls.servername).toBe('imap.gmail.com');
  });

  it('does not set servername when resolved.servername is null', () => {
    const cfg = makeClientCfg(baseAccount, resolved);
    expect(cfg.tls.servername).toBeUndefined();
  });

  it('uses the original hostname with a pinned multi-address lookup', () => {
    const lookup = vi.fn();
    const cfg = makeClientCfg(baseAccount, {
      host: '203.0.113.1',
      servername: 'imap.example.com',
      addresses: ['203.0.113.1', '203.0.113.2'],
      lookup,
    });
    expect(cfg.host).toBe('imap.example.com');
    expect(cfg.tls.lookup).toBe(lookup);
    expect(cfg.tls.autoSelectFamily).toBe(true);
    expect(cfg.tls.autoSelectFamilyAttemptTimeout).toBe(1000);
  });
});

// ── copyMessage DB side — insertCopiedSibling ────────────────────────────────
// The IMAP COPY itself runs through withFreshClient (not unit-testable without a
// live pool), so the destination-sibling INSERT is extracted here and tested with
// the UID a UIDPLUS copyuid map would yield — same seam as gtdRelocateGuard in 1a.

const findCall = (frag) => query.mock.calls.find(([sql]) => sql.includes(frag));
const countAdjusts = () => query.mock.calls.filter(([sql]) => sql.includes('UPDATE folders'));

describe('insertCopiedSibling', () => {
  beforeEach(() => query.mockReset());

  it('inserts the destination sibling from the source row with the copied UID', async () => {
    query.mockResolvedValueOnce({ rows: [{ id: 'row-new', is_read: true }] });
    query.mockResolvedValue({ rows: [] });

    await insertCopiedSibling('acct-1', 100, 'INBOX', 'Todo', 5001);

    const ins = findCall('INSERT INTO messages');
    expect(ins).toBeTruthy();
    // Content columns come from the source row; only uid ($4) and folder ($5) change.
    expect(ins[0]).toContain('FROM messages');
    expect(ins[0]).toContain('WHERE account_id = $1 AND folder = $2 AND uid = $3');
    // Idempotent against the next destination-folder sync.
    expect(ins[0]).toContain('ON CONFLICT (account_id, uid, folder) DO NOTHING');
    expect(ins[1]).toEqual(['acct-1', 'INBOX', 100, 5001, 'Todo']);
    // delivery_addresses is copied verbatim from the source row, same as list_unsubscribe.
    expect(ins[0]).toContain('delivery_addresses');
    // So is a draft's Bcc (0061), in both the INSERT list and the SELECT.
    expect(ins[0].match(/\bbcc_addresses\b/g)).toHaveLength(2);
    // A label copy keeps the provider identity alongside the RFC Message-ID.
    expect(ins[0].match(/\bprovider_msgid\b/g)).toHaveLength(2);
  });

  it('increments destination unread only when the copied message is unread', async () => {
    query.mockResolvedValueOnce({ rows: [{ id: 'row-new', is_read: false }] });
    query.mockResolvedValue({ rows: [] });
    await insertCopiedSibling('acct-1', 100, 'INBOX', 'Todo', 5001);
    // total +1, unread +1 for an unread copy.
    expect(countAdjusts()[0][1]).toEqual([1, 1, 'acct-1', 'Todo']);
  });

  it('counts total but not unread for a read copy', async () => {
    query.mockResolvedValueOnce({ rows: [{ id: 'row-new', is_read: true }] });
    query.mockResolvedValue({ rows: [] });
    await insertCopiedSibling('acct-1', 100, 'INBOX', 'Todo', 5001);
    expect(countAdjusts()[0][1]).toEqual([1, 0, 'acct-1', 'Todo']);
  });

  it('adjusts no counts when a prior sync already inserted the sibling (ON CONFLICT hit)', async () => {
    query.mockResolvedValueOnce({ rows: [] }); // DO NOTHING → no RETURNING row
    await insertCopiedSibling('acct-1', 100, 'INBOX', 'Todo', 5001);
    expect(countAdjusts()).toHaveLength(0);
  });
});

describe('rollbackCopiedMessageOnInsertFailure', () => {
  it('removes the confirmed server copy before rethrowing the insert failure', async () => {
    const manager = { permanentDeleteMessage: vi.fn().mockResolvedValue(true) };
    const account = { id: 'acct-1' };
    const insertError = new Error('database unavailable');
    await expect(rollbackCopiedMessageOnInsertFailure(
      manager, account, 'Delegated', 5001, insertError, 42n,
    )).rejects.toBe(insertError);
    expect(manager.permanentDeleteMessage).toHaveBeenCalledWith(account, 5001, 'Delegated', { expectUidValidity: 42n });
  });

  it.each(['rejects', 'refuses', 'unknown validity'])('logs an uncompensated copy when rollback %s and preserves the insert error', async failure => {
    const account = { id: 'rollback-log-fixture' };
    const manager = { permanentDeleteMessage: failure === 'rejects'
      ? vi.fn().mockRejectedValue(new Error('rollback connection lost'))
      : vi.fn().mockResolvedValue(false) };
    const insertError = new Error('insert failed');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(rollbackCopiedMessageOnInsertFailure(manager, account, 'Delegated', 5001, insertError,
        failure === 'unknown validity' ? null : 42n)).rejects.toBe(insertError);
      expect(log).toHaveBeenCalledOnce();
      const message = log.mock.calls[0].join(' ');
      const reason = failure === 'rejects' ? 'rollback connection lost' : 'Cannot safely roll back copy';
      for (const part of [account.id, 'Delegated', '5001', reason]) expect(message).toContain(part);
      if (failure === 'unknown validity') expect(manager.permanentDeleteMessage).not.toHaveBeenCalled();
    } finally { log.mockRestore(); }
  });
});

// ── upsertDraftMessageRecord — the row a reopened draft is built from ───────

describe('upsertDraftMessageRecord', () => {
  beforeEach(() => {
    query.mockReset();
    query.mockResolvedValue({ rows: [] });
  });

  const save = (meta, account = { id: 'acct-1' }) => ImapManager.prototype.upsertDraftMessageRecord.call({}, account, 'Drafts', 5, {
    messageId: '<d1@example.com>', subject: 's', fromName: 'A', fromEmail: 'a@example.com',
    to: [{ name: '', email: 'to@example.com' }], ...meta,
  });
  // The value bound to a column, found through the VALUES slot in the same position.
  const insertedValue = (col) => {
    const [sql, params] = findCall('INSERT INTO messages');
    const cols = sql.match(/INSERT INTO messages \(([^)]*)\)/)[1].split(',').map(s => s.trim());
    const vals = sql.match(/VALUES \(([^)]*)\)/)[1].split(',').map(s => s.trim());
    expect(cols).toContain(col);
    return params[Number(vals[cols.indexOf(col)].match(/^\$(\d+)/)[1]) - 1];
  };

  it('stores the Bcc, whose only other copy is the draft on the server', async () => {
    const bcc = [{ name: 'Hidden Person', email: 'hidden@example.com' }];
    await save({ bcc });
    expect(insertedValue('bcc_addresses')).toBe(JSON.stringify(bcc));
  });

  it('stores a draft without Bcc as an empty list, since NULL means unknown', async () => {
    await save({});
    expect(insertedValue('bcc_addresses')).toBe('[]');
  });

  it('takes the saved Bcc over whatever a racing sync wrote for the same uid', async () => {
    await save({ bcc: [] });
    const [sql] = findCall('INSERT INTO messages');
    expect(sql).toMatch(/bcc_addresses = EXCLUDED\.bcc_addresses/);
  });

  it('stores the Gmail provider identity when one is available', async () => {
    await save({ providerMsgid: '9007199254740993' }, { id: 'acct-1', imap_host: 'imap.gmail.com' });
    expect(insertedValue('provider_msgid')).toBe('9007199254740993');
    expect(findCall('INSERT INTO messages')[0]).toMatch(/provider_msgid = COALESCE\(EXCLUDED\.provider_msgid, messages\.provider_msgid\)/);
  });
});

describe('upsertSentMessageRecord provider identity', () => {
  beforeEach(() => {
    query.mockReset();
    query.mockResolvedValue({ rows: [] });
  });

  it('stores the Gmail provider identity when one is available', async () => {
    await ImapManager.prototype.upsertSentMessageRecord.call({},
      { id: 'acct-1', email_address: 'me@example.test', imap_host: 'imap.gmail.com' }, 'Sent', 5,
      { messageId: '<sent@example.test>', providerMsgid: '9007199254740993' });
    const [sql, params] = findCall('INSERT INTO messages');
    expect(sql).toMatch(/provider_msgid = COALESCE\(EXCLUDED\.provider_msgid, messages\.provider_msgid\)/);
    expect(params.at(-1)).toBe('9007199254740993');
  });
});

// ── removeMessageCopy DB side — deleteMessageCopyRow ─────────────────────────

describe('deleteMessageCopyRow', () => {
  beforeEach(() => query.mockReset());

  it('deletes exactly one folder copy, scoped by (account_id, uid, folder)', async () => {
    query.mockResolvedValueOnce({ rows: [{ is_read: true }] });
    query.mockResolvedValue({ rows: [] });

    await deleteMessageCopyRow('acct-1', 100, 'Todo');

    const del = findCall('DELETE FROM messages');
    expect(del[0]).toContain('WHERE account_id = $1 AND uid = $2 AND folder = $3');
    // Never keyed on message_id — sibling rows in other folders are left intact.
    expect(del[0]).not.toContain('message_id');
    expect(del[1]).toEqual(['acct-1', 100, 'Todo']);
  });

  it('decrements the folder count, dropping unread only if the removed copy was unread', async () => {
    query.mockResolvedValueOnce({ rows: [{ is_read: false }] });
    query.mockResolvedValue({ rows: [] });
    await deleteMessageCopyRow('acct-1', 100, 'Todo');
    expect(countAdjusts()[0][1]).toEqual([-1, -1, 'acct-1', 'Todo']);
  });

  it('adjusts no counts when the row was already gone', async () => {
    query.mockResolvedValueOnce({ rows: [] });
    await deleteMessageCopyRow('acct-1', 100, 'Todo');
    expect(countAdjusts()).toHaveLength(0);
  });
});

describe('syncFolderOnDemand coalescing', () => {
  it('a facade release cannot discard an in-progress core sync', async () => {
    const mgr = new ImapManager({ clients: new Set() });
    clearInterval(mgr._folderStatusTimer);
    const acct = { id: 'core-owner', user_id: 'u' };
    let finish;
    const sync = vi.spyOn(mgr, 'syncFolderViaPool').mockReturnValue(new Promise(resolve => { finish = resolve; }));
    const owner = mgr.syncFolderOnDemand(acct, 'Todo');
    const entry = mgr.onDemandSyncing.get(`${acct.id}:Todo`);
    try {
      mgr.pluginFacade.releaseFolderSync(acct.id, 'Todo');
      expect(mgr.onDemandSyncing.get(`${acct.id}:Todo`)).toBe(entry);
      expect(mgr.pluginFacade.tryClaimFolderSync(acct.id, 'Todo')).toBe(false);
      let settled = false;
      const waiter = mgr.syncFolderOnDemand(acct, 'Todo').then(() => { settled = true; });
      await new Promise(resolve => setImmediate(resolve));
      expect(settled).toBe(false);
      finish();
      await Promise.all([owner, waiter]);
      expect(sync).toHaveBeenCalledOnce();
    } finally { finish(); await owner; sync.mockRestore(); }
  });

  it('keeps one 30-second wait budget across an active-claim handoff', async () => {
    vi.useFakeTimers();
    const mgr = new ImapManager({ clients: new Set() });
    clearInterval(mgr._folderStatusTimer);
    vi.clearAllTimers();
    const acct = { id: 'handoff-owner', user_id: 'u' };
    const sync = vi.spyOn(mgr, 'syncFolderViaPool').mockResolvedValue();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      mgr.pluginFacade.tryClaimFolderSync(acct.id, 'Todo');
      let settled = false;
      const waiting = mgr.syncFolderOnDemand(acct, 'Todo', { freshAfterActive: true }).finally(() => { settled = true; });
      const failure = expect(waiting).rejects.toThrow(/timeout/i);
      await vi.advanceTimersByTimeAsync(20000);
      mgr.pluginFacade.releaseFolderSync(acct.id, 'Todo');
      mgr.pluginFacade.tryClaimFolderSync(acct.id, 'Todo');
      const replacement = mgr.onDemandSyncing.get(`${acct.id}:Todo`);
      await vi.advanceTimersByTimeAsync(9999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await failure;
      expect(settled).toBe(true);
      expect(warn).toHaveBeenCalledOnce();
      expect(sync).not.toHaveBeenCalled();
      expect(mgr.onDemandSyncing.get(`${acct.id}:Todo`)).toBe(replacement);
      mgr.pluginFacade.releaseFolderSync(acct.id, 'Todo');
    } finally { vi.useRealTimers(); vi.restoreAllMocks(); }
  });

  it('bounds a stuck claim wait without releasing its owner', async () => {
    vi.useFakeTimers();
    const mgr = new ImapManager({ clients: new Set() });
    clearInterval(mgr._folderStatusTimer);
    vi.clearAllTimers();
    const acct = { id: 'stuck-claim', user_id: 'u' };
    const sync = vi.spyOn(mgr, 'syncFolderViaPool').mockResolvedValue();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      mgr.pluginFacade.tryClaimFolderSync(acct.id, 'Todo');
      const entry = mgr.onDemandSyncing.get(`${acct.id}:Todo`);
      let settled = false;
      const waiting = mgr.pluginFacade.syncFolderOnDemand(acct, 'Todo').finally(() => { settled = true; });
      const failure = expect(waiting).rejects.toThrow(/timeout/i);
      await vi.advanceTimersByTimeAsync(29999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe(true);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/active folder sync.*timeout/i));
      expect(mgr.onDemandSyncing.get(`${acct.id}:Todo`)).toBe(entry);
      expect(sync).not.toHaveBeenCalled();
      expect(mgr.pluginFacade.tryClaimFolderSync(acct.id, 'Todo')).toBe(false);
      mgr.pluginFacade.releaseFolderSync(acct.id, 'Todo');
      await failure;
      await mgr.syncFolderOnDemand(acct, 'Todo');
      expect(sync).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); vi.restoreAllMocks(); }
  });

  it('runs a fresh sync after an older claimed sync when post-copy freshness is required', async () => {
    const mgr = new ImapManager({ clients: new Set() });
    clearInterval(mgr._folderStatusTimer);
    const acct = { id: 'acct-1', user_id: 'user-1', email_address: 'user@example.test' };
    expect(mgr.pluginFacade.tryClaimFolderSync(acct.id, 'Delegated')).toBe(true);
    const syncNow = vi.spyOn(mgr, 'syncFolderViaPool').mockResolvedValue(undefined);

    const waiting = mgr.pluginFacade.syncFolderOnDemand(acct, 'Delegated', { freshAfterActive: true });
    await Promise.resolve();
    expect(syncNow).not.toHaveBeenCalled();
    mgr.pluginFacade.releaseFolderSync(acct.id, 'Delegated');
    await waiting;

    expect(syncNow).toHaveBeenCalledTimes(1);
    expect(syncNow).toHaveBeenCalledWith(acct, 'Delegated');
  });
});

// ── ensureMailbox — provider-correct folder creation ─────────────────────────
// The namespace matrix (no-prefix + '/', 'INBOX.' + '.') is resolved INSIDE imapflow's
// normalizePath, which runs on mailboxCreate. So the unit here mocks mailboxCreate and
// asserts (a) we hand imapflow an ARRAY split on '/' — letting it join with the server
// delimiter and prepend the namespace prefix rather than us hand-joining — and (b) we
// surface imapflow's reported real path + created flag, treating already-exists (both the
// { created:false } return and a thrown "already exists") as success-not-created.

describe('ensureMailbox — namespace + already-exists matrix', () => {
  const clientReturning = (result) => ({ mailboxCreate: vi.fn().mockResolvedValue(result) });
  const clientThrowing = (err) => ({ mailboxCreate: vi.fn().mockRejectedValue(err) });

  it('flat server (no prefix, "/" delimiter): passes ["Todo"], surfaces the flat path as created', async () => {
    const client = clientReturning({ path: 'Todo', created: true });
    const res = await ensureMailbox(client, 'Todo');
    expect(client.mailboxCreate).toHaveBeenCalledWith(['Todo']);
    expect(res).toEqual({ path: 'Todo', created: true });
  });

  it('prefixed server ("INBOX." + "."): imapflow prefixes the array, we surface the real INBOX.Todo path', async () => {
    // imapflow's normalizePath turns ['Todo'] into 'INBOX.Todo' on a prefixed namespace
    // and returns it — we must report that, not the bare requested name.
    const client = clientReturning({ path: 'INBOX.Todo', created: true });
    const res = await ensureMailbox(client, 'Todo');
    expect(client.mailboxCreate).toHaveBeenCalledWith(['Todo']);
    expect(res).toEqual({ path: 'INBOX.Todo', created: true });
  });

  it('splits a nested name on "/" so imapflow joins with the server delimiter', async () => {
    const client = clientReturning({ path: 'INBOX.Work.Todo', created: true });
    const res = await ensureMailbox(client, 'Work/Todo');
    expect(client.mailboxCreate).toHaveBeenCalledWith(['Work', 'Todo']);
    expect(res).toEqual({ path: 'INBOX.Work.Todo', created: true });
  });

  it('already-exists via imapflow ALREADYEXISTS return: created=false with the real path', async () => {
    // imapflow catches ALREADYEXISTS and returns { created:false } + the normalized path
    // (covers a case-insensitive server reporting an existing "todo" for a requested "Todo").
    const client = clientReturning({ path: 'INBOX.todo', created: false });
    const res = await ensureMailbox(client, 'Todo');
    expect(res).toEqual({ path: 'INBOX.todo', created: false });
  });

  it('already-exists via a thrown NO with serverResponseCode ALREADYEXISTS: treated as created=false', async () => {
    // Real imapflow shape (lib/tools.js enhanceCommandError + lib/imap-flow.js NO/BAD
    // handling): err.message is always the generic 'Command failed'; the server's text
    // lands in err.responseText and the RFC 5530 code in err.serverResponseCode.
    const client = clientThrowing(
      Object.assign(new Error('Command failed'), {
        responseText: 'Mailbox already exists',
        serverResponseCode: 'ALREADYEXISTS',
      })
    );
    const res = await ensureMailbox(client, 'Todo');
    expect(res).toEqual({ path: 'Todo', created: false });
  });

  it('already-exists via a thrown NO with only responseText (non-RFC5530 server): treated as created=false', async () => {
    const client = clientThrowing(
      Object.assign(new Error('Command failed'), { responseText: 'Mailbox already exists' })
    );
    const res = await ensureMailbox(client, 'Watch');
    expect(res).toEqual({ path: 'Watch', created: false });
  });

  it('re-throws an unrelated failure with a realistic responseText/serverResponseCode shape', async () => {
    const client = clientThrowing(
      Object.assign(new Error('Command failed'), {
        responseText: 'Quota exceeded',
        serverResponseCode: 'OVERQUOTA',
      })
    );
    await expect(ensureMailbox(client, 'Todo')).rejects.toThrow('Command failed');
  });

  it('re-throws an unrelated failure (e.g. over quota) rather than swallowing it', async () => {
    const client = clientThrowing(new Error('Over quota'));
    await expect(ensureMailbox(client, 'Todo')).rejects.toThrow('Over quota');
  });

  it('falls back to the requested name when imapflow returns no path', async () => {
    const client = clientReturning(undefined);
    const res = await ensureMailbox(client, 'Reference');
    expect(res).toEqual({ path: 'Reference', created: false });
  });
});

// ── ensureMailbox — a plain-NO already-exists on a nested name (D#751) ─────────
// GreenMail (and other servers without RFC 5530 codes) answer a repeated CREATE with a plain NO and
// no path. The path is then the one the CREATE asked for, spelled as imapflow spelled it: the bare
// requested 'Reading/Later' named no folder on a '.'-delimited server, so every later COPY failed.
describe('ensureMailbox — the path of a folder that already existed, without a code', () => {
  const alreadyExists = () => Object.assign(new Error('Command failed'), { responseText: 'CREATE failed. Mailbox Reading.Later already exists.' });

  it.each([
    [{ prefix: '', delimiter: '.' }, 'Reading/Later', 'Reading.Later'],
    [{ prefix: 'INBOX.', delimiter: '.' }, 'Reading/Later', 'INBOX.Reading.Later'],
    [{ prefix: 'INBOX.', delimiter: '.' }, 'Receipt', 'INBOX.Receipt'],
    [{ prefix: '', delimiter: '/' }, 'Reading/Later', 'Reading/Later'],
    [{ prefix: 'INBOX.', delimiter: '.' }, 'inbox', 'INBOX'],
  ])('namespace %j: %s is %s', async (namespace, requested, expected) => {
    const client = { namespace, mailboxCreate: vi.fn().mockRejectedValue(alreadyExists()) };
    expect(await ensureMailbox(client, requested)).toEqual({ path: expected, created: false });
  });

  it('then resolves the casing of that path, not of the bare name', async () => {
    const client = {
      namespace: { prefix: '', delimiter: '.' },
      mailboxCreate: vi.fn().mockRejectedValue(alreadyExists()),
      list: vi.fn().mockResolvedValue([{ path: 'INBOX' }, { path: 'Reading' }, { path: 'Reading.later' }]),
    };
    expect(await ensureMailbox(client, 'Reading/Later', { resolvePath: true })).toEqual({ path: 'Reading.later', created: false });
  });

  it('createdPathFor matches imapflow normalizePath for the arrays ensureMailbox hands it', async () => {
    const { default: tools } = await import('imapflow/lib/tools.js');
    for (const namespace of [{ prefix: '', delimiter: '.' }, { prefix: 'INBOX.', delimiter: '.' }, { prefix: '', delimiter: '/' }]) {
      for (const name of ['Todo', 'Work/Todo', 'INBOX', 'INBOX.Todo', 'a/b/c']) {
        expect(createdPathFor({ namespace }, name)).toBe(tools.normalizePath({ namespace }, name.split('/')));
      }
    }
  });
});

// ── ensureMailbox — case-insensitive casing resolution ────────────────────────
// On a case-insensitive server an existing "TODO" satisfies a "Todo" CREATE, but imapflow's
// already-exists result echoes the REQUESTED casing. Persisting that (planGtdFolderPersist)
// never case-matches the synced rows' folder value. With resolvePath set (by the callers that
// persist the path), the already-exists branches resolve the real casing from the folder LIST;
// classify leaves it off so it skips the extra round-trip.
describe('ensureMailbox — case-insensitive casing resolution', () => {
  it('ALREADYEXISTS return + resolvePath: resolves the server casing from LIST', async () => {
    const client = {
      mailboxCreate: vi.fn().mockResolvedValue({ path: 'Todo', created: false }),
      list: vi.fn().mockResolvedValue([{ path: 'INBOX' }, { path: 'TODO' }]),
    };
    const res = await ensureMailbox(client, 'Todo', { resolvePath: true });
    expect(res).toEqual({ path: 'TODO', created: false });
    expect(client.list).toHaveBeenCalledTimes(1);
  });

  it('plain-NO throw + resolvePath: resolves the casing from the bare requested name', async () => {
    const client = {
      mailboxCreate: vi.fn().mockRejectedValue(
        Object.assign(new Error('Command failed'), { responseText: 'Mailbox already exists' })
      ),
      list: vi.fn().mockResolvedValue([{ path: 'TODO' }]),
    };
    const res = await ensureMailbox(client, 'Todo', { resolvePath: true });
    expect(res).toEqual({ path: 'TODO', created: false });
  });

  it('does NOT list without resolvePath — the hot classify path skips the round-trip', async () => {
    const client = {
      mailboxCreate: vi.fn().mockResolvedValue({ path: 'Todo', created: false }),
      list: vi.fn().mockResolvedValue([{ path: 'TODO' }]),
    };
    const res = await ensureMailbox(client, 'Todo');
    expect(res).toEqual({ path: 'Todo', created: false });
    expect(client.list).not.toHaveBeenCalled();
  });

  it('prefers an exact match to a case variant listed before it (case-sensitive server)', async () => {
    const client = {
      mailboxCreate: vi.fn().mockResolvedValue({ path: 'INBOX.Snoozed', created: false }),
      list: vi.fn().mockResolvedValue([{ path: 'INBOX' }, { path: 'INBOX.snoozed' }, { path: 'INBOX.Snoozed' }]),
    };
    const res = await ensureMailbox(client, 'Snoozed', { resolvePath: true });
    expect(res).toEqual({ path: 'INBOX.Snoozed', created: false });
  });

  it('falls back to the known path when the LIST has no case-insensitive match', async () => {
    const client = {
      mailboxCreate: vi.fn().mockResolvedValue({ path: 'Todo', created: false }),
      list: vi.fn().mockResolvedValue([{ path: 'Inbox' }, { path: 'Sent' }]),
    };
    expect(await ensureMailbox(client, 'Todo', { resolvePath: true })).toEqual({ path: 'Todo', created: false });
  });

  it('never throws when the LIST itself fails — falls back to the input path', async () => {
    const client = {
      mailboxCreate: vi.fn().mockResolvedValue({ path: 'Todo', created: false }),
      list: vi.fn().mockRejectedValue(new Error('LIST failed')),
    };
    expect(await ensureMailbox(client, 'Todo', { resolvePath: true })).toEqual({ path: 'Todo', created: false });
  });

  it('a freshly-created folder never triggers a lookup, even with resolvePath', async () => {
    const client = {
      mailboxCreate: vi.fn().mockResolvedValue({ path: 'INBOX.Todo', created: true }),
      list: vi.fn(),
    };
    expect(await ensureMailbox(client, 'Todo', { resolvePath: true })).toEqual({ path: 'INBOX.Todo', created: true });
    expect(client.list).not.toHaveBeenCalled();
  });
});

// ── ensureMailbox — flat-namespace hierarchy guard ────────────────────────────
// A server whose personal-namespace delimiter is null cannot represent nesting: imapflow would
// join ['Projects','Todo'] with '' into "ProjectsTodo". Guard nested paths loudly, but only when
// the namespace is KNOWN to be flat (an unfetched namespace is left to imapflow).
describe('ensureMailbox — flat-namespace hierarchy guard', () => {
  it('throws a clear error for a nested path when the namespace delimiter is null', async () => {
    const client = { namespace: { prefix: '', delimiter: null }, mailboxCreate: vi.fn() };
    await expect(ensureMailbox(client, 'Projects/Todo')).rejects.toThrow(/hierarchy/i);
    expect(client.mailboxCreate).not.toHaveBeenCalled();
  });

  it('allows a single-segment name on a flat-namespace server', async () => {
    const client = { namespace: { prefix: '', delimiter: null }, mailboxCreate: vi.fn().mockResolvedValue({ path: 'Todo', created: true }) };
    expect(await ensureMailbox(client, 'Todo')).toEqual({ path: 'Todo', created: true });
  });

  it('allows a nested path when the server advertises a hierarchy delimiter', async () => {
    const client = { namespace: { prefix: 'INBOX.', delimiter: '.' }, mailboxCreate: vi.fn().mockResolvedValue({ path: 'INBOX.Work.Todo', created: true }) };
    const res = await ensureMailbox(client, 'Work/Todo');
    expect(client.mailboxCreate).toHaveBeenCalledWith(['Work', 'Todo']);
    expect(res).toEqual({ path: 'INBOX.Work.Todo', created: true });
  });

  it('does not guard a nested path when the namespace is unknown (bare client)', async () => {
    const client = { mailboxCreate: vi.fn().mockResolvedValue({ path: 'INBOX.Work.Todo', created: true }) };
    expect(await ensureMailbox(client, 'Work/Todo')).toEqual({ path: 'INBOX.Work.Todo', created: true });
  });
});

// ── emitSectionsChanged — generic label-feed refresh dispatch ─────────────────
// Core's generic notify: an ordinary mail mutation (delete/purge/backfill/flag flip) changed
// the messages table outside a label plugin's tick, so core dispatches the `sectionsChanged`
// hook and each active plugin decides whether to broadcast its own refresh. The wrapper's only
// job is the cheap changedCount gate + the dispatch; the GTD-specific enabled-gate + broadcast
// live in the plugin handler (see plugins/gtd/hooks.test.js). Here we assert the dispatch
// contract by spying on the registry.
describe('emitSectionsChanged', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('dispatches the sectionsChanged hook with the mutation context when rows changed', async () => {
    const spy = vi.spyOn(pluginRegistry, 'runHook').mockResolvedValue([]);
    const mgr = { broadcast: vi.fn() };
    const account = { id: 'acct-sc-on', user_id: 'user-1' };
    await emitSectionsChanged(mgr, account, 4);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith('sectionsChanged', { mgr, account, changedCount: 4 });
  });

  it('never dispatches — no plugin work at all — when nothing changed', async () => {
    const spy = vi.spyOn(pluginRegistry, 'runHook').mockResolvedValue([]);
    await emitSectionsChanged({ broadcast: vi.fn() }, { id: 'acct-sc-zero', user_id: 'user-1' }, 0);
    expect(spy).not.toHaveBeenCalled();
  });
});

// ── _startPluginSyncTimers / _stopPluginSyncTimers — plugin background ticks ──
// The GTD label-folder tick is now a plugin-declared background task; core just arms/tears down
// a jittered timer per active plugin, keyed `${accountId}::${pluginId}`. These assert the generic
// scheduler: it honors sync.isActive, fires the tick, and tears down per-account independently.

describe('_startPluginSyncTimers / _stopPluginSyncTimers', () => {
  const makeMgr = () => { const m = Object.create(ImapManager.prototype); m.pluginSyncIntervals = new Map(); m.pluginFacade = { __facade: true }; return m; };
  let listSpy;

  beforeEach(() => { vi.useFakeTimers(); vi.spyOn(Math, 'random').mockReturnValue(0); });
  afterEach(() => { listSpy?.mockRestore(); vi.restoreAllMocks(); vi.useRealTimers(); });

  it('arms a jittered first fire then a steady interval for an active plugin tick', async () => {
    const tick = vi.fn().mockResolvedValue(undefined);
    listSpy = vi.spyOn(pluginRegistry, 'list').mockReturnValue([
      { id: 'fake', sync: { intervalMs: 1000, isActive: () => true, tick } },
    ]);
    const mgr = makeMgr();
    const account = { id: 'a1', user_id: 'u1', email_address: 'e@x' };
    await mgr._startPluginSyncTimers(account); // isActive is awaited before arming
    expect(tick).not.toHaveBeenCalled();     // still waiting on the (zeroed) jitter delay
    vi.advanceTimersByTime(1);               // jitter fires
    expect(tick).toHaveBeenCalledTimes(1);
    expect(tick).toHaveBeenCalledWith({ mgr: mgr.pluginFacade, account }); // facade, not the raw engine
    vi.advanceTimersByTime(1000);            // one steady interval later
    expect(tick).toHaveBeenCalledTimes(2);
  });

  it('arms nothing for a plugin whose sync.isActive rejects the account', async () => {
    const tick = vi.fn();
    listSpy = vi.spyOn(pluginRegistry, 'list').mockReturnValue([
      { id: 'gated', sync: { intervalMs: 1000, isActive: (ctx) => ctx.account.on === true, tick } },
    ]);
    const mgr = makeMgr();
    await mgr._startPluginSyncTimers({ id: 'a2', on: false });
    expect(mgr.pluginSyncIntervals.size).toBe(0);
    vi.advanceTimersByTime(5000);
    expect(tick).not.toHaveBeenCalled();
  });

  it('ignores a plugin with no sync descriptor', async () => {
    listSpy = vi.spyOn(pluginRegistry, 'list').mockReturnValue([{ id: 'routeronly' }]);
    const mgr = makeMgr();
    await mgr._startPluginSyncTimers({ id: 'a3' });
    expect(mgr.pluginSyncIntervals.size).toBe(0);
  });

  it('tears down only the given account\'s timers', async () => {
    const tick = vi.fn();
    listSpy = vi.spyOn(pluginRegistry, 'list').mockReturnValue([
      { id: 'fake', sync: { intervalMs: 1000, isActive: () => true, tick } },
    ]);
    const mgr = makeMgr();
    await mgr._startPluginSyncTimers({ id: 'a1', user_id: 'u1' });
    await mgr._startPluginSyncTimers({ id: 'a2', user_id: 'u1' });
    expect(mgr.pluginSyncIntervals.size).toBe(2);
    mgr._stopPluginSyncTimers('a1');
    expect(mgr.pluginSyncIntervals.has('a1::fake')).toBe(false);
    expect(mgr.pluginSyncIntervals.has('a2::fake')).toBe(true);
    expect(mgr.pluginSyncIntervals.size).toBe(1);
  });
});

// ── createKeyedSemaphore — per-host backfill concurrency cap ───────────────────

describe('createKeyedSemaphore', () => {
  it('runs up to `limit` holders per key concurrently', async () => {
    const sem = createKeyedSemaphore(2);
    await sem.acquire('h');
    await sem.acquire('h');
    expect(sem.activeCount('h')).toBe(2);
    expect(sem.waitingCount('h')).toBe(0);
  });

  it('queues acquirers beyond the limit until a release', async () => {
    const sem = createKeyedSemaphore(1);
    await sem.acquire('h');
    let entered = false;
    const p = sem.acquire('h').then(() => { entered = true; });
    await Promise.resolve();
    expect(sem.waitingCount('h')).toBe(1);
    expect(entered).toBe(false);
    sem.release('h');
    await p;
    expect(entered).toBe(true);
    expect(sem.waitingCount('h')).toBe(0);
    expect(sem.activeCount('h')).toBe(1);
  });

  it('hands slots to waiters in FIFO order', async () => {
    const sem = createKeyedSemaphore(1);
    await sem.acquire('h');
    const order = [];
    const a = sem.acquire('h').then(() => order.push('a'));
    const b = sem.acquire('h').then(() => order.push('b'));
    await Promise.resolve();
    sem.release('h');
    await a;
    sem.release('h');
    await b;
    expect(order).toEqual(['a', 'b']);
  });

  it('treats different keys independently', async () => {
    const sem = createKeyedSemaphore(1);
    await sem.acquire('h1');
    await sem.acquire('h2'); // different host — not blocked by h1 being full
    expect(sem.activeCount('h1')).toBe(1);
    expect(sem.activeCount('h2')).toBe(1);
  });

  it('cleans up the entry once fully released', async () => {
    const sem = createKeyedSemaphore(1);
    await sem.acquire('h');
    sem.release('h');
    expect(sem.activeCount('h')).toBe(0);
    expect(sem.waitingCount('h')).toBe(0);
  });

  it('release is a safe no-op for an unknown key', () => {
    const sem = createKeyedSemaphore(1);
    expect(() => sem.release('never-acquired')).not.toThrow();
  });
});

// ── connection-refusal cooldown ───────────────────────────────────────────────

describe('isConnectionRefusal', () => {
  it.each([
    'Connection not available',
    'Too many simultaneous connections',
    'Maximum number of connections exceeded',
    'Please try again later',
    'Account temporarily locked',
    'THROTTLED: too many requests',
    'rate limit exceeded',
    'Fresh sync connect timeout (30000ms)',
    // Real capture of Yahoo refusing a connection burst (Mozilla bug 1727971), which is
    // the provider and the symptom reported in #474. Reaches us via extractImapError.
    '[LIMIT] CAPABILITY Rate limit hit.',
    // A bare [LIMIT] with wording we have never seen still means back off.
    '[LIMIT] Some limit we have not seen before',
  ])('flags a refusal: %s', (msg) => {
    expect(isConnectionRefusal(msg)).toBe(true);
  });

  it.each([
    ['Invalid credentials'],
    ['Mailbox does not exist'],
    ['ECONNRESET'],
    // Mid-operation timeouts are NOT connection-limit signals — must stay retry-normal.
    ['Socket timeout'],
    ['Fresh sync wall-clock timeout (55000ms)'],
    [''],
    [null],
    [undefined],
  ])('does not flag a non-refusal: %s', (msg) => {
    expect(isConnectionRefusal(msg)).toBe(false);
  });
});

describe('parsePersistentCap', () => {
  it('parses a positive integer as the cap', () => {
    expect(parsePersistentCap('5')).toBe(5);
    expect(parsePersistentCap('1')).toBe(1);
  });
  it.each(['0', '-3', '', 'abc', null, undefined, ' '])('treats %s as unlimited', (raw) => {
    expect(parsePersistentCap(raw)).toBe(Infinity);
  });
});

describe('resolvePersistentCap', () => {
  it('is unlimited when neither env nor profile caps', () => {
    expect(resolvePersistentCap(Infinity, undefined)).toBe(Infinity);
  });
  it('uses whichever cap is set', () => {
    expect(resolvePersistentCap(Infinity, 4)).toBe(4);
    expect(resolvePersistentCap(6, undefined)).toBe(6);
  });
  it('takes the tighter of the two', () => {
    expect(resolvePersistentCap(10, 3)).toBe(3);
    expect(resolvePersistentCap(2, 8)).toBe(2);
  });
  it('ignores non-positive caps', () => {
    expect(resolvePersistentCap(0, 0)).toBe(Infinity);
  });
});

describe('persistentEligible', () => {
  const host = ['a', 'b', 'c', 'd']; // stable order (created_at, then id)
  it('is always eligible when the cap is unlimited or non-positive', () => {
    expect(persistentEligible(host, 'd', Infinity)).toBe(true);
    expect(persistentEligible(host, 'd', 0)).toBe(true);
  });
  it('keeps the first `cap` accounts persistent and demotes the rest', () => {
    expect(persistentEligible(host, 'a', 2)).toBe(true);
    expect(persistentEligible(host, 'b', 2)).toBe(true);
    expect(persistentEligible(host, 'c', 2)).toBe(false); // surplus → poll-only
    expect(persistentEligible(host, 'd', 2)).toBe(false);
  });
  it('fails safe to eligible for an account not in the host list', () => {
    expect(persistentEligible(host, 'zz', 2)).toBe(true);
  });
});

describe('shouldRetryIPv4', () => {
  const dual = ['93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946'];
  it('retries IPv4-only on a timeout for a dual-stack host', () => {
    expect(shouldRetryIPv4('IMAP connect timeout (30000ms)', dual)).toBe(true);
    expect(shouldRetryIPv4('Reconnect timeout (40000ms)', dual)).toBe(true);
  });
  it('does not retry when the failure was not a timeout (auth/refusal/cert)', () => {
    expect(shouldRetryIPv4('Invalid credentials', dual)).toBe(false);
    expect(shouldRetryIPv4('Too many simultaneous connections', dual)).toBe(false);
    expect(shouldRetryIPv4('self signed certificate', dual)).toBe(false);
  });
  it('does not retry when the host is single-family (nothing to fall back to)', () => {
    expect(shouldRetryIPv4('connect timeout', ['93.184.216.34'])).toBe(false);            // v4-only
    expect(shouldRetryIPv4('connect timeout', ['2606:2800:220:1::1'])).toBe(false);       // v6-only
    expect(shouldRetryIPv4('connect timeout', [])).toBe(false);
    expect(shouldRetryIPv4('connect timeout', undefined)).toBe(false);
  });
  it('handles empty/nullish error messages', () => {
    expect(shouldRetryIPv4('', dual)).toBe(false);
    expect(shouldRetryIPv4(null, dual)).toBe(false);
  });
  it('does not retry when a provider refusal was seen during the attempt (#384)', () => {
    // A timeout on a dual-stack host would normally retry, but a refusal means back off instead.
    expect(shouldRetryIPv4('connect timeout', dual, true)).toBe(false);
    expect(shouldRetryIPv4('connect timeout', dual, false)).toBe(true);
  });
});

describe('connectCooldownMs', () => {
  it('grows exponentially from 30s and caps at 15 min', () => {
    expect(connectCooldownMs(1)).toBe(30_000);
    expect(connectCooldownMs(2)).toBe(60_000);
    expect(connectCooldownMs(3)).toBe(120_000);
    expect(connectCooldownMs(4)).toBe(240_000);
    expect(connectCooldownMs(5)).toBe(480_000);
    expect(connectCooldownMs(6)).toBe(900_000); // 960k clamped to the 15-min cap
    expect(connectCooldownMs(20)).toBe(900_000);
  });

  it('treats 0 / negative failures as at least one', () => {
    expect(connectCooldownMs(0)).toBe(30_000);
    expect(connectCooldownMs(-3)).toBe(30_000);
  });
});

// ── effectiveSyncIntervalMs — provider interval clamp ─────────────────────────

describe('effectiveSyncIntervalMs', () => {
  it('clamps to the provider cap when the requested interval is longer', () => {
    // PurelyMail uses IDLE for instant push; the periodic tick is only a ~2-min backstop cap.
    expect(effectiveSyncIntervalMs(account('imap.purelymail.com'), 300000)).toBe(120000);
  });

  it('leaves a faster-than-cap request untouched', () => {
    expect(effectiveSyncIntervalMs(account('imap.purelymail.com'), 5000)).toBe(5000);
  });

  it('passes the requested interval through for providers without a cap', () => {
    expect(effectiveSyncIntervalMs(account('imap.fastmail.com'), 60000)).toBe(60000);
    expect(effectiveSyncIntervalMs(account('imap.gmail.com'), 120000)).toBe(120000);
  });
});

// ── folderSyncDue — periodic folder-structure sync gate ──────────────────────

describe('folderSyncDue', () => {
  it('is due immediately when the account has never folder-synced', () => {
    expect(folderSyncDue(1800000, undefined, 5000000)).toBe(true);
  });

  it('is not due again within the interval', () => {
    expect(folderSyncDue(1800000, 5000000, 5000000 + 1799999)).toBe(false);
  });

  it('is due once the interval has elapsed', () => {
    expect(folderSyncDue(1800000, 5000000, 5000000 + 1800000)).toBe(true);
  });

  it('never fires when disabled (0 = never)', () => {
    expect(folderSyncDue(0, undefined, Number.MAX_SAFE_INTEGER)).toBe(false);
  });
});

// ── connectStaggerFor — initial connect pacing (#218) ─────────────────────────

describe('connectStaggerFor', () => {
  it('spaces a connection-sensitive provider (PurelyMail) wider than a lenient one (Gmail)', () => {
    const pm = providerProfile(account('imap.purelymail.com'));
    const gmail = providerProfile(account('imap.gmail.com'));
    expect(connectStaggerFor(pm, 1)).toBeGreaterThan(connectStaggerFor(gmail, 1));
  });

  it('widens the gap as account count grows, capped at 2x the base', () => {
    const pm = providerProfile(account('imap.purelymail.com'));
    expect(connectStaggerFor(pm, 100)).toBeGreaterThan(connectStaggerFor(pm, 1));
    expect(connectStaggerFor(pm, 100)).toBe(2400); // 1200 base x capped factor 2
  });

  it('defaults to a 200ms base for providers without an explicit stagger (Gmail)', () => {
    const gmail = providerProfile(account('imap.gmail.com'));
    expect(connectStaggerFor(gmail, 1)).toBe(208); // 200 x (1 + 1/25)
  });

  it('never drops below the base for an empty account list', () => {
    const pm = providerProfile(account('imap.purelymail.com'));
    expect(connectStaggerFor(pm, 0)).toBe(1200);
  });
});

// ── planModseqSync — CONDSTORE delta-sync strategy decision ────────────────────

describe('planModseqSync', () => {
  it('forces a full sync when the local cache is empty but a nonempty server has an equal modseq', () => {
    expect(planModseqSync({
      storedModseq: '100',
      serverModseq: '100',
      uidValidityChanged: false,
      maxKnownUid: 0,
      serverExists: 1,
    })).toBe('full');
  });

  it('forces a full sync when the local cache is empty and the server modseq advanced', () => {
    expect(planModseqSync({
      storedModseq: '100',
      serverModseq: '101',
      uidValidityChanged: false,
      maxKnownUid: 0,
      serverExists: 1,
    })).toBe('full');
  });

  it('leaves an empty local cache and empty server unchanged when the modseqs match', () => {
    expect(planModseqSync({
      storedModseq: '100',
      serverModseq: '100',
      uidValidityChanged: false,
      maxKnownUid: 0,
      serverExists: 0,
    })).toBe('unchanged');
  });

  it('retains the existing CONDSTORE plans when the local cache has a UID watermark', () => {
    const localState = { maxKnownUid: 50, serverExists: 50 };
    expect(planModseqSync({ ...localState, storedModseq: '100', serverModseq: '100', uidValidityChanged: false })).toBe('unchanged');
    expect(planModseqSync({ ...localState, storedModseq: '100', serverModseq: '101', uidValidityChanged: false })).toBe('delta');
    expect(planModseqSync({ ...localState, storedModseq: '100', serverModseq: '100', uidValidityChanged: true })).toBe('full');
    expect(planModseqSync({ ...localState, storedModseq: null, serverModseq: '100', uidValidityChanged: false })).toBe('full');
    expect(planModseqSync({ ...localState, storedModseq: '100', serverModseq: null, uidValidityChanged: false })).toBe('full');
  });

  it('falls back to full sync when there is no stored baseline (first sync / seed)', () => {
    expect(planModseqSync({ storedModseq: null, serverModseq: '42', uidValidityChanged: false })).toBe('full');
  });

  it('falls back to full sync when the server has no modseq (no CONDSTORE)', () => {
    expect(planModseqSync({ storedModseq: '42', serverModseq: null, uidValidityChanged: false })).toBe('full');
    expect(planModseqSync({ storedModseq: null, serverModseq: null, uidValidityChanged: false })).toBe('full');
  });

  it('forces full sync on a UIDVALIDITY change even when the modseqs happen to match', () => {
    // modseq is only comparable within a UIDVALIDITY epoch — a matching value across a
    // reset must NOT be treated as "nothing changed".
    expect(planModseqSync({ storedModseq: '100', serverModseq: '100', uidValidityChanged: true })).toBe('full');
    expect(planModseqSync({ storedModseq: '100', serverModseq: '200', uidValidityChanged: true })).toBe('full');
  });

  it('returns "unchanged" when the stored watermark equals the server modseq', () => {
    expect(planModseqSync({ storedModseq: '500', serverModseq: '500', uidValidityChanged: false })).toBe('unchanged');
  });

  it('returns "delta" when the server modseq has advanced', () => {
    expect(planModseqSync({ storedModseq: '500', serverModseq: '501', uidValidityChanged: false })).toBe('delta');
  });

  it('accepts BigInt and string interchangeably (ImapFlow yields BigInt, pg yields string)', () => {
    expect(planModseqSync({ storedModseq: '77', serverModseq: 77n, uidValidityChanged: false })).toBe('unchanged');
    expect(planModseqSync({ storedModseq: 77n, serverModseq: '78', uidValidityChanged: false })).toBe('delta');
  });

  it('compares in BigInt so values above 2^53 stay exact (a JS Number would collapse them)', () => {
    // 9007199254740993 and ...992 are indistinguishable as JS Numbers (both round to 2^53).
    const a = '9007199254740992';
    const b = '9007199254740993';
    expect(Number(a) === Number(b)).toBe(true);            // the trap we must avoid
    expect(planModseqSync({ storedModseq: a, serverModseq: b, uidValidityChanged: false })).toBe('delta');
    expect(planModseqSync({ storedModseq: b, serverModseq: b, uidValidityChanged: false })).toBe('unchanged');
  });
});

// ── syncMessages — empty-cache/modseq wiring ─────────────────────────────────

describe('syncMessages — empty local cache vs nonempty server (wiring)', () => {
  beforeEach(() => {
    query.mockReset();
    parseMessage.mockReset();
    ['acct-sync-empty-cache', 'acct-sync-watermark'].forEach(invalidateGtdConfigCache);
  });

  it('empty cache forces the full metadata scan', async () => {
    const account = {
      id: 'acct-sync-empty-cache',
      user_id: 'user-1',
      email_address: 'me@example.com',
      gtd_enabled: false,
      categorization_enabled: false,
      imap_host: 'imap.example.com',
    };
    const client = {
      noop: vi.fn(async () => true),
      getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }),
      mailbox: { exists: 1, uidValidity: 100, highestModseq: 500n },
      fetch: vi.fn(async function* () { yield { uid: 501, seq: 1 }; }),
    };
    query.mockImplementation((sql) => {
      if (sql.includes('SELECT uid_validity, highest_modseq, notify_from_uid, notify_uid_validity FROM folders')) {
        return Promise.resolve({ rows: [{ uid_validity: 100, highest_modseq: '500' }] });
      }
      if (sql.includes('COUNT(*) FILTER (WHERE is_read = false)')) return Promise.resolve({ rows: [{ n: 0 }] });
      if (sql.includes('INSERT INTO folders')) return Promise.resolve({ rows: [] });
      if (sql.includes('COALESCE(MAX(uid), 0)')) return Promise.resolve({ rows: [{ max_uid: 0 }] });
      if (sql.includes('SELECT gtd_enabled, gtd_folders FROM email_accounts')) {
        return Promise.resolve({ rows: [{ gtd_enabled: false, gtd_folders: {} }] });
      }
      if (sql.includes("preferences->>'categorizationEnabled'")) return Promise.resolve({ rows: [{ val: false }] });
      if (sql.includes('INSERT INTO messages')) return Promise.resolve({ rows: [{ id: 'msg-1', is_new: true }] });
      if (sql.includes('UPDATE folders SET highest_modseq')) return Promise.resolve({ rows: [] });
      if (sql.includes('UPDATE email_accounts SET last_sync')) return Promise.resolve({ rows: [] });
      return Promise.resolve({ rows: [] });
    });
    parseMessage.mockResolvedValue({
      uid: 501,
      messageId: null,
      subject: 'Watch first message',
      fromName: 'External',
      fromEmail: 'them@example.com',
      to: [],
      cc: [],
      replyTo: [],
      inReplyTo: null,
      references: null,
      date: new Date('2026-07-17T10:00:00Z'),
      snippet: 'hi',
      isRead: true,
      isStarred: false,
      hasAttachments: false,
      flags: ['\\Seen'],
      isBulk: false,
      parsedHeaders: {},
    });

    const result = await ImapManager.prototype.syncMessages.call({}, account, client, 'Watch', 50, false, true);

    expect(client.fetch).toHaveBeenCalledTimes(1);
    expect(client.fetch.mock.calls[0][0]).toBe('1:*');
    expect(client.fetch.mock.calls[0][1]).toEqual(expect.objectContaining({
      envelope: true,
      bodyStructure: true,
      flags: true,
      uid: true,
    }));
    expect(client.fetch.mock.calls[0][2]).toBeUndefined();
    const insertIndex = query.mock.calls.findIndex(([sql]) => sql.includes('INSERT INTO messages'));
    const modseqUpdateIndex = query.mock.calls.findIndex(([sql]) => sql.includes('UPDATE folders SET highest_modseq'));
    expect(insertIndex).toBeGreaterThanOrEqual(0);
    expect(modseqUpdateIndex).toBeGreaterThan(insertIndex);
    expect(result).toEqual(expect.objectContaining({ insertedCount: 1 }));
  });

  // A message a move dropped the row of (no new uid, #665) is filed again by this sync: it gets
  // back what MailFlow knew and is not new mail. Any other new message still is.
  it('gives a message filed again after a move without a new uid its kept state, and does not treat it as new', async () => {
    const account = {
      id: 'acct-sync-carry', user_id: 'user-1', email_address: 'me@example.com',
      gtd_enabled: false, categorization_enabled: false, imap_host: 'imap.example.com',
    };
    const client = {
      noop: vi.fn(async () => true),
      getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }),
      mailbox: { exists: 2, uidValidity: 100, highestModseq: 500n },
      fetch: vi.fn(async function* () { yield { uid: 501 }; yield { uid: 502 }; }),
    };
    query.mockImplementation((sql, params) => {
      if (sql.includes('SELECT uid_validity, highest_modseq, notify_from_uid, notify_uid_validity FROM folders')) return Promise.resolve({ rows: [{ uid_validity: 100, highest_modseq: '500' }] });
      if (sql.includes('COUNT(*) FILTER (WHERE is_read = false)')) return Promise.resolve({ rows: [{ n: 0 }] });
      if (sql.includes('COALESCE(MAX(uid), 0)')) return Promise.resolve({ rows: [{ max_uid: 0 }] });
      if (sql.includes('SELECT gtd_enabled, gtd_folders FROM email_accounts')) return Promise.resolve({ rows: [{ gtd_enabled: false, gtd_folders: {} }] });
      if (sql.includes("preferences->>'categorizationEnabled'")) return Promise.resolve({ rows: [{ val: false }] });
      if (sql.includes('INSERT INTO messages')) return Promise.resolve({ rows: [{ id: `row-${params[1]}`, is_new: true }] });
      return Promise.resolve({ rows: [] });
    });
    const base = {
      fromName: 'Them', fromEmail: 'them@example.com', to: [], cc: [], replyTo: [], inReplyTo: null, references: null,
      snippet: 'hi', isStarred: false, hasAttachments: false, isBulk: false, parsedHeaders: {},
    };
    parseMessage
      .mockResolvedValueOnce({ ...base, uid: 501, messageId: '<moved@x>', subject: 'Moved', date: new Date('2026-11-04T10:00:00Z'), isRead: false, flags: [] })
      .mockResolvedValueOnce({ ...base, uid: 502, messageId: '<fresh@x>', subject: 'Fresh', date: new Date('2026-11-04T11:00:00Z'), isRead: true, flags: ['\\Seen'] });
    clearCarries();
    rememberDroppedRows('Archive', [{ account_id: 'acct-sync-carry', message_id: '<moved@x>', date: '2026-11-04T10:00:00Z', spam_analyzed_at: '2026-11-04T10:00:05Z', spam_user_override: 'ham', category: 'social' }]);
    const mgr = { maybeClassifyNewMessage: vi.fn(), broadcast: vi.fn() };

    const result = await ImapManager.prototype.syncMessages.call(mgr, account, client, 'Archive', 50, false, true);

    expect(result).toEqual(expect.objectContaining({ insertedCount: 2 }));
    const carry = query.mock.calls.find(([sql]) => sql.startsWith('UPDATE messages SET spam_'));
    expect(carry).toEqual(['UPDATE messages SET spam_analyzed_at = $2, spam_user_override = $3, category = $4 WHERE id = $1', ['row-501', '2026-11-04T10:00:05Z', 'ham', 'social']]);
    // Only the fresh message is classified; the moved one, though unread, raises no new mail.
    expect(mgr.maybeClassifyNewMessage).toHaveBeenCalledTimes(1);
    expect(mgr.maybeClassifyNewMessage.mock.calls[0][1]).toBe('row-502');
    expect(mgr.broadcast.mock.calls.filter(([m]) => m?.type === 'new_messages')).toEqual([]);
    expect(hasCarries()).toBe(false);
  });

  // A rule can move a message before its spam check lands; the re-filed copy still gets one.
  it('still spam-checks a message filed again before it was ever analyzed', async () => {
    const account = { id: 'acct-sync-carry2', user_id: 'user-1', email_address: 'me@example.com', gtd_enabled: false, categorization_enabled: false, imap_host: 'imap.example.com' };
    const client = {
      noop: vi.fn(async () => true),
      getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }),
      mailbox: { exists: 1, uidValidity: 100, highestModseq: 500n },
      fetch: vi.fn(async function* () { yield { uid: 501 }; }),
    };
    query.mockImplementation((sql, params) => {
      if (sql.includes('SELECT uid_validity, highest_modseq, notify_from_uid, notify_uid_validity FROM folders')) return Promise.resolve({ rows: [{ uid_validity: 100, highest_modseq: '500' }] });
      if (sql.includes('COUNT(*) FILTER (WHERE is_read = false)')) return Promise.resolve({ rows: [{ n: 0 }] });
      if (sql.includes('COALESCE(MAX(uid), 0)')) return Promise.resolve({ rows: [{ max_uid: 0 }] });
      if (sql.includes('SELECT gtd_enabled, gtd_folders FROM email_accounts')) return Promise.resolve({ rows: [{ gtd_enabled: false, gtd_folders: {} }] });
      if (sql.includes('INSERT INTO messages')) return Promise.resolve({ rows: [{ id: `row-${params[1]}`, is_new: true }] });
      return Promise.resolve({ rows: [] });
    });
    parseMessage.mockResolvedValueOnce({
      uid: 501, messageId: '<early@x>', subject: 'Early', fromName: 'Them', fromEmail: 'them@example.com', to: [], cc: [], replyTo: [],
      inReplyTo: null, references: null, date: new Date('2026-11-04T10:00:00Z'), snippet: 'hi', isRead: false, isStarred: false,
      hasAttachments: false, flags: [], isBulk: false, parsedHeaders: {},
    });
    clearCarries();
    rememberDroppedRows('Archive', [{ account_id: 'acct-sync-carry2', message_id: '<early@x>', date: '2026-11-04T10:00:00Z', spam_analyzed_at: null, category: 'social' }]);
    const mgr = { maybeClassifyNewMessage: vi.fn(), broadcast: vi.fn() };

    await ImapManager.prototype.syncMessages.call(mgr, account, client, 'Archive', 50, false, true);

    expect(mgr.maybeClassifyNewMessage).toHaveBeenCalledTimes(1);
    expect(mgr.maybeClassifyNewMessage.mock.calls[0][1]).toBe('row-501');
    expect(mgr.broadcast.mock.calls.filter(([m]) => m?.type === 'new_messages')).toEqual([]);
  });

  it('populated cache keeps the old UID-watermark behavior', async () => {
    const account = {
      id: 'acct-sync-watermark',
      user_id: 'user-1',
      email_address: 'me@example.com',
      gtd_enabled: false,
      categorization_enabled: false,
      imap_host: 'imap.example.com',
    };
    const client = {
      noop: vi.fn(async () => true),
      getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }),
      mailbox: { exists: 50, uidValidity: 100, highestModseq: 500n },
      fetch: vi.fn(async function* () {}),
    };
    query.mockImplementation((sql) => {
      if (sql.includes('SELECT uid_validity, highest_modseq, notify_from_uid, notify_uid_validity FROM folders')) {
        return Promise.resolve({ rows: [{ uid_validity: 100, highest_modseq: '500' }] });
      }
      if (sql.includes('COUNT(*) FILTER (WHERE is_read = false)')) return Promise.resolve({ rows: [{ n: 0 }] });
      if (sql.includes('INSERT INTO folders')) return Promise.resolve({ rows: [] });
      if (sql.includes('COALESCE(MAX(uid), 0)')) return Promise.resolve({ rows: [{ max_uid: 50 }] });
      if (sql.includes('SELECT gtd_enabled, gtd_folders FROM email_accounts')) {
        return Promise.resolve({ rows: [{ gtd_enabled: false, gtd_folders: {} }] });
      }
      if (sql.includes('UPDATE email_accounts SET last_sync')) return Promise.resolve({ rows: [] });
      return Promise.resolve({ rows: [] });
    });

    await ImapManager.prototype.syncMessages.call({}, account, client, 'Watch', 50, false, true);

    expect(client.fetch).toHaveBeenCalledTimes(1);
    expect(client.fetch).toHaveBeenCalledWith(
      '51:*',
      expect.objectContaining({ envelope: true, bodyStructure: true }),
      { uid: true }
    );
    expect(query.mock.calls.some(([sql]) => sql.includes('UPDATE folders SET highest_modseq'))).toBe(false);
  });

  // A read or star set elsewhere on old mail is pulled too: CHANGEDSINCE keeps the answer to what
  // changed, so the scan covers the whole mailbox, except on a server that ignores it (iCloud).
  describe('the flag delta scan', () => {
    const deltaScanFor = async (account) => {
      clearChangedSinceIgnored();
      const client = {
        noop: vi.fn(async () => true),
        getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }),
        mailbox: { exists: 9000, uidValidity: 100, highestModseq: 500n },
        fetch: vi.fn(async function* () {}),
      };
      query.mockImplementation((sql) => {
        if (sql.includes('SELECT uid_validity, highest_modseq, notify_from_uid, notify_uid_validity FROM folders')) {
          return Promise.resolve({ rows: [{ uid_validity: 100, highest_modseq: '400' }] });
        }
        if (sql.includes('COUNT(*) FILTER (WHERE is_read = false)')) return Promise.resolve({ rows: [{ n: 0 }] });
        if (sql.includes('COALESCE(MAX(uid), 0)')) return Promise.resolve({ rows: [{ max_uid: 9000 }] });
        if (sql.includes('SELECT gtd_enabled, gtd_folders FROM email_accounts')) {
          return Promise.resolve({ rows: [{ gtd_enabled: false, gtd_folders: {} }] });
        }
        return Promise.resolve({ rows: [] });
      });
      const mgr = { _applyFlagUpdates: vi.fn(async () => 0), broadcast: vi.fn() };
      await ImapManager.prototype.syncMessages.call(mgr, account, client, 'Archive', 50, false, true);
      return client.fetch.mock.calls.find(([, fields]) => fields.flags && !fields.envelope);
    };
    const base = {
      user_id: 'user-1', email_address: 'me@example.com', gtd_enabled: false, categorization_enabled: false,
    };

    it('asks for every UID changed since the watermark, not only recent ones', async () => {
      const call = await deltaScanFor({ ...base, id: 'acct-delta-gmail', imap_host: 'imap.gmail.com' });
      expect(call[0]).toBe('1:*');
      expect(call[2]).toEqual({ uid: true, changedSince: 400n });
    });

    it('keeps a recent window on iCloud, which ignores changedSince', async () => {
      const call = await deltaScanFor({ ...base, id: 'acct-delta-icloud', imap_host: 'imap.mail.me.com' });
      expect(call[0]).toBe('4001:*');
    });
  });

  it('hands a newly-inserted INBOX row to the inboxIngest hook when a plugin is active', async () => {
    // wire: an active inbox-ingest plugin makes syncMessages collect the new row's id and
    // dispatch runHook('inboxIngest', …). We spy the registry rather than register a real
    // plugin so the singleton stays clean for other suites.
    const hasActive = vi.spyOn(pluginRegistry, 'hasActiveAsync').mockImplementation(async (name) => name === 'inboxIngest');
    const runHook = vi.spyOn(pluginRegistry, 'runHook').mockResolvedValue([]);
    try {
      const account = {
        id: 'acct-ingest', user_id: 'user-1', email_address: 'me@example.com',
        gtd_enabled: true, categorization_enabled: false, imap_host: 'imap.example.com',
      };
      const client = {
        noop: vi.fn(async () => true),
        getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }),
        mailbox: { exists: 1, uidValidity: 100, highestModseq: 500n },
        fetch: vi.fn(async function* () { yield { uid: 501 }; }),
      };
      query.mockImplementation((sql) => {
        if (sql.includes('SELECT uid_validity, highest_modseq, notify_from_uid, notify_uid_validity FROM folders')) {
          return Promise.resolve({ rows: [{ uid_validity: 100, highest_modseq: '500' }] });
        }
        if (sql.includes('COUNT(*) FILTER (WHERE is_read = false)')) return Promise.resolve({ rows: [{ n: 0 }] });
        if (sql.includes('INSERT INTO folders')) return Promise.resolve({ rows: [] });
        if (sql.includes('COALESCE(MAX(uid), 0)')) return Promise.resolve({ rows: [{ max_uid: 0 }] });
        if (sql.includes('SELECT gtd_enabled, gtd_folders FROM email_accounts')) {
          return Promise.resolve({ rows: [{ gtd_enabled: true, gtd_folders: {} }] });
        }
        if (sql.includes('INSERT INTO messages')) return Promise.resolve({ rows: [{ id: 'ingest-1', is_new: true }] });
        if (sql.includes('UPDATE folders SET highest_modseq')) return Promise.resolve({ rows: [] });
        if (sql.includes('UPDATE email_accounts SET last_sync')) return Promise.resolve({ rows: [] });
        return Promise.resolve({ rows: [] });
      });
      // Arrived already \Seen, so it never enters the unread notification list — it must still
      // reach inboxIngest via the read-inclusive candidate set.
      parseMessage.mockResolvedValue({
        uid: 501, messageId: '<in1@x>', subject: 'Reply', fromName: 'External', fromEmail: 'them@example.com',
        to: [], cc: [], replyTo: [], inReplyTo: null, references: null, date: new Date('2026-07-17T10:00:00Z'),
        snippet: 'hi', isRead: true, isStarred: false, hasAttachments: false, flags: ['\\Seen'], isBulk: false, parsedHeaders: {},
      });

      const mgr = { pluginFacade: { __facade: true } };
      await ImapManager.prototype.syncMessages.call(mgr, account, client, 'INBOX', 50, false, true);

      expect(hasActive).toHaveBeenCalledWith('inboxIngest', { account });
      // The hook receives the bounded facade, never the raw engine (`this`).
      expect(runHook).toHaveBeenCalledWith('inboxIngest', {
        mgr: mgr.pluginFacade, account, newInboxIds: ['ingest-1'], deletedIds: new Set(),
      });
    } finally {
      hasActive.mockRestore();
      runHook.mockRestore();
    }
  });

  it('does not dispatch inboxIngest when no ingest plugin is active', async () => {
    const hasActive = vi.spyOn(pluginRegistry, 'hasActiveAsync').mockResolvedValue(false);
    const runHook = vi.spyOn(pluginRegistry, 'runHook').mockResolvedValue([]);
    try {
      const account = {
        id: 'acct-no-ingest', user_id: 'user-1', email_address: 'me@example.com',
        gtd_enabled: false, categorization_enabled: false, imap_host: 'imap.example.com',
      };
      const client = {
        noop: vi.fn(async () => true),
        getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }),
        mailbox: { exists: 1, uidValidity: 100, highestModseq: 500n },
        fetch: vi.fn(async function* () { yield { uid: 501 }; }),
      };
      query.mockImplementation((sql) => {
        if (sql.includes('SELECT uid_validity, highest_modseq, notify_from_uid, notify_uid_validity FROM folders')) return Promise.resolve({ rows: [{ uid_validity: 100, highest_modseq: '500' }] });
        if (sql.includes('COUNT(*) FILTER (WHERE is_read = false)')) return Promise.resolve({ rows: [{ n: 0 }] });
        if (sql.includes('COALESCE(MAX(uid), 0)')) return Promise.resolve({ rows: [{ max_uid: 0 }] });
        if (sql.includes('INSERT INTO messages')) return Promise.resolve({ rows: [{ id: 'x', is_new: true }] });
        return Promise.resolve({ rows: [] });
      });
      parseMessage.mockResolvedValue({
        uid: 501, messageId: '<in2@x>', subject: 'Reply', fromName: 'External', fromEmail: 'them@example.com',
        to: [], cc: [], replyTo: [], inReplyTo: null, references: null, date: new Date('2026-07-17T10:00:00Z'),
        snippet: 'hi', isRead: true, isStarred: false, hasAttachments: false, flags: ['\\Seen'], isBulk: false, parsedHeaders: {},
      });

      await ImapManager.prototype.syncMessages.call({}, account, client, 'INBOX', 50, false, true);
      expect(runHook).not.toHaveBeenCalledWith('inboxIngest', expect.anything());
    } finally {
      hasActive.mockRestore();
      runHook.mockRestore();
    }
  });
});

describe('syncMessages — unread_count recompute ordering (folder badge fix)', () => {
  it('recomputes folders.unread_count from rows AFTER inserting new messages', async () => {
    // The provisional unread_count written before the fetch left on-demand folders (e.g. Junk)
    // showing a stale badge until their next sync. syncMessages must recompute from actual rows
    // AFTER the INSERT so the cached count reflects the just-synced messages.
    const hasActive = vi.spyOn(pluginRegistry, 'hasActiveAsync').mockResolvedValue(false);
    const runHook = vi.spyOn(pluginRegistry, 'runHook').mockResolvedValue([]);
    try {
      const account = {
        id: 'acct-junk', user_id: 'user-1', email_address: 'me@example.com',
        gtd_enabled: false, categorization_enabled: false, imap_host: 'imap.example.com',
      };
      const client = {
        noop: vi.fn(async () => true),
        getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }),
        mailbox: { exists: 1, uidValidity: 100, highestModseq: 500n },
        fetch: vi.fn(async function* () { yield { uid: 501 }; }),
      };
      query.mockReset();
      query.mockImplementation((sql) => {
        if (sql.includes('SELECT uid_validity, highest_modseq, notify_from_uid, notify_uid_validity FROM folders')) return Promise.resolve({ rows: [{ uid_validity: 100, highest_modseq: '500' }] });
        if (sql.includes('COUNT(*) FILTER (WHERE is_read = false)') && !sql.includes('UPDATE folders')) return Promise.resolve({ rows: [{ n: 0 }] });
        if (sql.includes('COALESCE(MAX(uid), 0)')) return Promise.resolve({ rows: [{ max_uid: 0 }] });
        if (sql.includes('INSERT INTO messages')) return Promise.resolve({ rows: [{ id: 'new-1', is_new: true }] });
        return Promise.resolve({ rows: [] });
      });
      parseMessage.mockReset();
      // Already-\Seen so the message doesn't enter the new-mail notification path (which needs a
      // broadcast stub); it is still INSERTed, which is all the ordering assertion needs.
      parseMessage.mockResolvedValue({
        uid: 501, messageId: '<n1@x>', subject: 'Spam', fromName: 'Sketchy', fromEmail: 's@x.com',
        to: [], cc: [], replyTo: [], inReplyTo: null, references: null, date: new Date('2026-08-20T10:00:00Z'),
        snippet: 'hi', isRead: true, isStarred: false, hasAttachments: false, flags: ['\\Seen'], isBulk: false, parsedHeaders: {},
      });

      await ImapManager.prototype.syncMessages.call({ pluginFacade: {} }, account, client, 'Junk', 100, false, true);

      const calls = query.mock.calls.map(c => c[0]);
      const insertIdx = calls.findIndex(sql => sql.includes('INSERT INTO messages'));
      const recomputeIdx = calls.findIndex(sql =>
        sql.includes('UPDATE folders') && sql.includes('unread_count = (SELECT COUNT(*) FILTER (WHERE m.is_read = false)'));
      expect(insertIdx).toBeGreaterThanOrEqual(0);
      expect(recomputeIdx).toBeGreaterThanOrEqual(0);
      expect(recomputeIdx).toBeGreaterThan(insertIdx);            // recompute strictly after insert
      expect(query.mock.calls[recomputeIdx][1]).toEqual(['acct-junk', 'Junk']); // scoped to this folder
    } finally {
      hasActive.mockRestore();
      runHook.mockRestore();
    }
  });
});

describe('_syncSpamFolder — periodic spam poll guards', () => {
  const account = { id: 'a1', user_id: 'u1', folder_mappings: null, imap_host: 'imap.example.com' };

  it('no-ops when the account has no resolvable spam folder', async () => {
    query.mockReset();
    query.mockResolvedValue({ rows: [] }); // resolveSpamFolder finds nothing
    const ctx = { _secondaryConnectBlocked: () => null, onDemandSyncing: new Map(), broadcast: vi.fn(), syncMessages: vi.fn() };
    await ImapManager.prototype._syncSpamFolder.call(ctx, account);
    expect(ctx.syncMessages).not.toHaveBeenCalled();
    expect(ctx.broadcast).not.toHaveBeenCalled();
  });

  it('skips when an on-demand sync of that spam folder is already running (no collision)', async () => {
    query.mockReset();
    // resolveSpamFolder's special-use lookup (identified by its name-regex clause) yields "Junk".
    query.mockImplementation((sql) =>
      sql.includes('lower(name) ~') ? Promise.resolve({ rows: [{ path: 'Junk' }] }) : Promise.resolve({ rows: [] }));
    const ctx = {
      _secondaryConnectBlocked: () => null,
      onDemandSyncing: new Map([['a1:Junk', { promise: Promise.resolve(), release: null }]]),
      _tryClaimFolderSync: ImapManager.prototype._tryClaimFolderSync,
      broadcast: vi.fn(),
      syncMessages: vi.fn(),
    };
    await ImapManager.prototype._syncSpamFolder.call(ctx, account);
    expect(ctx.syncMessages).not.toHaveBeenCalled();
    expect(ctx.broadcast).not.toHaveBeenCalled();
    expect(ctx.onDemandSyncing.has('a1:Junk')).toBe(true); // guard left intact for the running sync
  });
});

// A plain-text message with a photo that is disposed inline and has a Content-ID:
// there is no HTML body to reference it.
const textWithInlinePhoto = {
  type: 'multipart/mixed',
  childNodes: [
    { part: '1', type: 'text/plain', encoding: '7bit', parameters: { charset: 'utf-8' } },
    {
      part: '2', type: 'image/jpeg', encoding: 'base64', id: '<x@apple>', size: 40000,
      disposition: 'inline', dispositionParameters: { filename: 'IMG_0001.jpeg' },
    },
  ],
};

describe('walkStructure attachment classification', () => {
  const walk = (node) => {
    const results = { textParts: [], attachments: [] };
    walkStructure(node, results);
    return results;
  };

  it('strips bidi overrides from attachment names, so "invoice<RLO>fdp.exe" cannot pose as a PDF', () => {
    const results = walk({
      type: 'multipart/mixed',
      childNodes: [
        { part: '1', type: 'text/plain', encoding: '7bit', parameters: { charset: 'utf-8' } },
        { part: '2', type: 'application/octet-stream', encoding: 'base64', disposition: 'attachment',
          dispositionParameters: { filename: 'invoice\u202Efdp.exe' } },
        { part: '3', type: 'application/octet-stream', encoding: 'base64',
          parameters: { name: 'a\u2066b\u2069c\u200Fd\u061Ce\u202Af.bin' } },
      ],
    });
    expect(results.attachments.map(a => a.filename)).toEqual(['invoicefdp.exe', 'abcdef.bin']);
  });

  it('treats an attached HTML file as an attachment, not body text', () => {
    const results = walk({
      type: 'multipart/mixed',
      childNodes: [
        { part: '1', type: 'text/plain', encoding: 'quoted-printable', parameters: { charset: 'utf-8' } },
        {
          part: '2', type: 'text/html', encoding: 'base64',
          disposition: 'attachment',
          dispositionParameters: { filename: 'report.html' },
          size: 2048,
        },
      ],
    });
    expect(results.textParts).toHaveLength(1);
    expect(results.textParts[0].type).toBe('text/plain');
    expect(results.attachments).toHaveLength(1);
    expect(results.attachments[0]).toMatchObject({
      part: '2', filename: 'report.html', type: 'text/html', encoding: 'base64',
    });
  });

  it('treats an attached text file as an attachment', () => {
    const results = walk({
      part: '2', type: 'text/plain', encoding: 'base64',
      disposition: 'attachment',
      dispositionParameters: { filename: 'server.log' },
    });
    expect(results.textParts).toHaveLength(0);
    expect(results.attachments).toHaveLength(1);
    expect(results.attachments[0].filename).toBe('server.log');
  });

  it('still treats undisposed HTML parts as the message body', () => {
    const results = walk({
      type: 'multipart/alternative',
      childNodes: [
        { part: '1', type: 'text/plain', encoding: '7bit' },
        { part: '2', type: 'text/html', encoding: 'quoted-printable' },
      ],
    });
    expect(results.textParts.map(p => p.type)).toEqual(['text/plain', 'text/html']);
    expect(results.attachments).toHaveLength(0);
  });

  it('attachment-disposed images are attachments; cid images stay inline', () => {
    const results = walk({
      type: 'multipart/related',
      childNodes: [
        { part: '1', type: 'text/html', encoding: '7bit' },
        { part: '2', type: 'image/png', encoding: 'base64', id: '<logo@x>' },
        {
          part: '3', type: 'image/jpeg', encoding: 'base64',
          disposition: 'attachment', dispositionParameters: { filename: 'photo.jpg' },
        },
      ],
    });
    expect(results.inlineImages).toHaveLength(1);
    expect(results.inlineImages[0].cid).toBe('logo@x');
    expect(results.attachments).toHaveLength(1);
    expect(results.attachments[0].filename).toBe('photo.jpg');
  });

  it('named non-text parts without a disposition are still attachments', () => {
    const results = walk({
      part: '2', type: 'application/pdf', encoding: 'base64',
      parameters: { name: 'invoice.pdf' },
    });
    expect(results.attachments).toHaveLength(1);
    expect(results.attachments[0].filename).toBe('invoice.pdf');
  });

  it('treats an inline-disposed named HTML file alongside a body as an attachment', () => {
    const results = walk({
      type: 'multipart/mixed',
      childNodes: [
        { part: '1', type: 'text/html', encoding: 'quoted-printable' },
        {
          part: '2', type: 'text/html', encoding: 'base64', size: 4096,
          disposition: 'inline', dispositionParameters: { filename: 'report.html' },
        },
      ],
    });
    expect(results.textParts.map(p => p.part)).toEqual(['1']);
    expect(results.attachments).toHaveLength(1);
    expect(results.attachments[0]).toMatchObject({
      part: '2', filename: 'report.html', type: 'text/html', encoding: 'base64', size: 4096,
    });
  });

  it('treats an undisposed text part named via Content-Type as an attachment', () => {
    const results = walk({
      type: 'multipart/mixed',
      childNodes: [
        { part: '1', type: 'text/plain', encoding: '7bit' },
        { part: '2', type: 'text/plain', encoding: '7bit', parameters: { name: 'server.log' } },
      ],
    });
    expect(results.textParts.map(p => p.part)).toEqual(['1']);
    expect(results.attachments.map(a => a.filename)).toEqual(['server.log']);
    expect(results.attachments[0].encoding).toBe('7bit');
  });

  it('keeps named text parts as body when no unnamed body part exists', () => {
    const results = walk({
      type: 'multipart/alternative',
      childNodes: [
        { part: '1', type: 'text/plain', encoding: '7bit', parameters: { name: 'body.txt' } },
        { part: '2', type: 'text/html', encoding: '7bit', parameters: { name: 'body.html' } },
      ],
    });
    expect(results.textParts.map(p => p.type)).toEqual(['text/plain', 'text/html']);
    expect(results.attachments).toHaveLength(0);
  });
});

describe('attachment-only messages have no body', () => {
  const zipRoot = {
    part: '1', type: 'application/zip', encoding: 'base64', size: 1024,
    disposition: 'attachment',
    dispositionParameters: { filename: 'google.com!example.com!1.zip' },
  };

  it('does not serve a single-part attachment root as the message text', () => {
    // A DMARC aggregate report: the whole message is one application/zip part.
    const msg = { bodyStructure: zipRoot, bodyParts: new Map([['1', Buffer.from('UEsDBBQ=')]]) };
    const body = extractBodyFromMsg(msg);
    expect(body.html).toBeNull();
    expect(body.text).toBeNull();
    expect(body.attachments.map(a => a.filename)).toEqual(['google.com!example.com!1.zip']);
  });

  it('does not fall back to the first part of a multipart holding only a file', () => {
    const results = { textParts: [], attachments: [] };
    walkStructure({ type: 'multipart/mixed', childNodes: [zipRoot] }, results);
    expect(results.textParts).toHaveLength(0);
    expect(bodyFallbackApplies(results)).toBe(false);
  });

  it('still promotes a bare unrecognized single part to text', () => {
    const msg = {
      bodyStructure: { part: '1', type: 'text/plain', encoding: '7bit', parameters: { charset: 'utf-8' } },
      bodyParts: new Map([['1', Buffer.from('hello')]]),
    };
    expect(extractBodyFromMsg(msg).text).toBe('hello');
    expect(bodyFallbackApplies({ textParts: [], attachments: [] })).toBe(true);
  });
});

// A forwarded message attached as a file. imapflow gives a message/rfc822 part the embedded
// message's structure as children, reusing the wrapper's part number (so its parts are 2.1, 2.2).
describe('walkStructure attached messages', () => {
  const walk = (node) => {
    const results = { textParts: [], attachments: [], inlineImages: [], calendarParts: [] };
    walkStructure(node, results);
    return results;
  };
  const forwarded = (wrapper, innerChildren) => ({
    type: 'multipart/mixed',
    childNodes: [
      { part: '1', type: 'text/plain', encoding: '7bit', parameters: { charset: 'utf-8' } },
      {
        part: '2', type: 'message/rfc822', encoding: '7bit', size: 5120,
        envelope: { subject: 'Quarterly report' },
        ...wrapper,
        childNodes: [{ part: '2', type: 'multipart/mixed', childNodes: innerChildren }],
      },
    ],
  });
  const innerBodyAndPdf = [
    { part: '2.1', type: 'text/html', encoding: 'quoted-printable', parameters: { charset: 'utf-8' } },
    { part: '2.2', type: 'application/pdf', encoding: 'base64', size: 900,
      disposition: 'attachment', dispositionParameters: { filename: 'inner.pdf' } },
  ];

  it('lists a forward-as-attachment (Gmail style) as one .eml and keeps the outer body (#466)', () => {
    const results = walk(forwarded(
      { disposition: 'attachment', dispositionParameters: { filename: 'Fwd.eml' }, parameters: { name: 'Fwd.eml' } },
      innerBodyAndPdf,
    ));
    expect(results.textParts.map(p => p.part)).toEqual(['1']);
    expect(results.attachments).toEqual([{
      part: '2', filename: 'Fwd.eml', type: 'message/rfc822', encoding: '7bit', size: 5120,
      disposition: 'attachment',
      contains: [{ filename: 'inner.pdf', type: 'application/pdf' }],
    }]);
  });

  it('names an unnamed attached message after its subject (Outlook style)', () => {
    const results = walk(forwarded({ disposition: 'attachment' }, innerBodyAndPdf));
    expect(results.attachments.map(a => a.filename)).toEqual(['Quarterly report.eml']);
    expect(results.textParts.map(p => p.part)).toEqual(['1']);
  });

  it('treats an inline message/rfc822 with a filename as an attachment too', () => {
    const results = walk(forwarded({ disposition: 'inline', dispositionParameters: { filename: 'x.eml' } }, innerBodyAndPdf));
    expect(results.attachments.map(a => [a.part, a.filename, a.type])).toEqual([['2', 'x.eml', 'message/rfc822']]);
  });

  // #812: a report's own notice is its body, and the original it carries is listed as an .eml. It
  // used to be walked into, and an original with HTML replaced the notice: a bounce showed the
  // message that bounced and not why.
  const bounce = (notice, original) => ({
    type: 'multipart/report',
    childNodes: [
      ...notice,
      { part: '2', type: 'message/delivery-status', encoding: '7bit' },
      { part: '3', type: 'message/rfc822', encoding: '7bit', size: 2048, envelope: { subject: 'Original' }, childNodes: original },
    ],
  });
  const plainNotice = [{ part: '1', type: 'text/plain', encoding: '7bit', parameters: { charset: 'utf-8' } }];
  const htmlOriginal = [{ part: '3', type: 'multipart/alternative', childNodes: [
    { part: '3.1', type: 'text/plain', encoding: '7bit', parameters: { charset: 'utf-8' } },
    { part: '3.2', type: 'text/html', encoding: 'quoted-printable', parameters: { charset: 'utf-8' } },
  ] }];

  it('shows a bounce\'s own notice and lists the message that bounced as an .eml (Postfix)', () => {
    const results = walk(bounce(plainNotice, htmlOriginal));
    expect(results.textParts.map(p => p.part)).toEqual(['1']);
    expect(results.attachments).toEqual([{
      part: '3', filename: 'Original.eml', type: 'message/rfc822', encoding: '7bit', size: 2048, disposition: '',
    }]);
  });

  it('takes a notice with plain and HTML alternatives as the report\'s own text (Exchange)', () => {
    const results = walk(bounce([{ part: '1', type: 'multipart/alternative', childNodes: [
      { part: '1.1', type: 'text/plain', encoding: '7bit', parameters: { charset: 'utf-8' } },
      { part: '1.2', type: 'text/html', encoding: '7bit', parameters: { charset: 'utf-8' } },
    ] }], htmlOriginal));
    expect(results.textParts.map(p => p.part)).toEqual(['1.1', '1.2']);
    expect(results.attachments.map(a => [a.part, a.filename])).toEqual([['3', 'Original.eml']]);
  });

  it('still shows the original inline when a report has no text of its own', () => {
    const results = walk(bounce([], htmlOriginal));
    expect(results.attachments).toEqual([]);
    expect(results.textParts.map(p => p.part)).toEqual(['3.1', '3.2']);
  });

  it('does not take an attached file in a report for its own text', () => {
    const results = walk(bounce([{ part: '1', type: 'text/plain', encoding: '7bit', disposition: 'attachment',
      dispositionParameters: { filename: 'log.txt' } }], htmlOriginal));
    expect(results.textParts.map(p => p.part)).toEqual(['3.1', '3.2']);
    expect(results.attachments.map(a => a.filename)).toEqual(['log.txt']);
  });

  it('records files nested in a forward of a forward, flattened and capped', () => {
    const innerForward = {
      part: '2.2', type: 'message/rfc822', encoding: '7bit', disposition: 'attachment',
      envelope: { subject: 'Deeper' },
      childNodes: [{ part: '2.2', type: 'multipart/mixed', childNodes: [
        { part: '2.2.1', type: 'text/plain', encoding: '7bit' },
        { part: '2.2.2', type: 'application/octet-stream', encoding: 'base64',
          disposition: 'attachment', dispositionParameters: { filename: 'invoice.pdf.exe' } },
      ] }],
    };
    const results = walk(forwarded({ disposition: 'attachment' }, [innerBodyAndPdf[0], innerForward]));
    expect(results.attachments).toHaveLength(1);
    // Risky files are listed first (see the cap below).
    expect(results.attachments[0].contains).toEqual([
      { filename: 'invoice.pdf.exe', type: 'application/octet-stream' },
      { filename: 'Deeper.eml', type: 'message/rfc822' },
    ]);

    const many = Array.from({ length: 80 }, (_, i) => ({
      part: `2.${i + 2}`, type: 'image/png', encoding: 'base64',
      disposition: 'attachment', dispositionParameters: { filename: `p${i}.png` },
    }));
    const capped = walk(forwarded({ disposition: 'attachment' }, [innerBodyAndPdf[0], ...many]));
    expect(capped.attachments[0].contains).toHaveLength(50);

    // Padding the forward with harmless files must not push a program past the cap.
    const padded = walk(forwarded({ disposition: 'attachment' }, [innerBodyAndPdf[0], ...many, {
      part: '2.99', type: 'application/octet-stream', encoding: 'base64',
      disposition: 'attachment', dispositionParameters: { filename: 'payload.exe' },
    }]));
    expect(padded.attachments[0].contains).toHaveLength(50);
    expect(padded.attachments[0].contains[0]).toEqual({ filename: 'payload.exe', type: 'application/octet-stream' });
  });

  it('strips bidi overrides and control characters from the derived name', () => {
    const results = walk(forwarded(
      { disposition: 'attachment', envelope: { subject: 'Pay\r\nnow \u202Efdp.exe' } },
      innerBodyAndPdf,
    ));
    expect(results.attachments[0].filename).toBe('Pay  now fdp.exe.eml');
  });

  it('stores the .eml for the attachment list built at sync', () => {
    const msg = { bodyStructure: forwarded({ disposition: 'attachment' }, innerBodyAndPdf) };
    expect(attachmentsFromStructure(msg).map(a => a.filename)).toEqual(['Quarterly report.eml']);
  });
});

describe('calendar-only messages', () => {
  const calendarRoot = {
    part: '1', type: 'text/calendar', encoding: '7bit',
    parameters: { charset: 'utf-8', method: 'REQUEST' },
  };
  const ics = 'BEGIN:VCALENDAR\r\nMETHOD:REQUEST\r\nBEGIN:VEVENT\r\nSUMMARY:Planning\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n';

  it('collects a bare text/calendar root as a calendar part, not body text', () => {
    const results = { textParts: [], attachments: [] };
    walkStructure(calendarRoot, results);
    expect(results.textParts).toHaveLength(0);
    expect(results.calendarParts.map(p => p.part)).toEqual(['1']);
    expect(bodyFallbackApplies(results)).toBe(false);
  });

  it('does not store raw VCALENDAR source as the synced body', () => {
    const msg = { bodyStructure: calendarRoot, bodyParts: new Map([['1', Buffer.from(ics)]]) };
    const body = extractBodyFromMsg(msg);
    expect(body.text).toBeNull();
    expect(body.html).toBeNull();
  });

  it('keeps the html alternative of a multipart invite as its body', () => {
    const msg = {
      bodyStructure: {
        type: 'multipart/alternative',
        childNodes: [
          { part: '1', type: 'text/html', encoding: '7bit', parameters: { charset: 'utf-8' } },
          { ...calendarRoot, part: '2' },
        ],
      },
      bodyParts: new Map([['1', Buffer.from('<p>Invite</p>')], ['2', Buffer.from(ics)]]),
    };
    expect(extractBodyFromMsg(msg).html).toBe('<p>Invite</p>');
  });
});

// The body route caches the list fetchMessageBody returns, and every download route
// resolves parts from that cache, so a part missing from it cannot be opened at all.
// Most of these drive the real fetchMessageBody and fetchAttachment through the pool
// against a fake server holding one message; the synced-body cases call
// extractBodyFromMsg, which lists the same parts.
describe('inline images the body never shows are listed as attachments', () => {
  let seq = 700;
  function serve(structure, parts) {
    const account = { id: `acct-parts-${++seq}`, user_id: 'u1', imap_host: 'imap.example.test', email_address: 'p@example.test', auth_user: 'p', auth_pass: 'enc' };
    const requested = [];
    ImapFlow.mockImplementation(function () {
      const client = new EventEmitter();
      client.usable = true;
      client.connect = vi.fn(() => Promise.resolve());
      client.logout = vi.fn(() => Promise.resolve());
      client.close = vi.fn();
      client.getMailboxLock = vi.fn(async () => ({ release() {} }));
      client.fetch = vi.fn(async function* (range, fetchQuery) {
        requested.push(...(fetchQuery.bodyParts || []));
        yield {
          uid: 42,
          bodyStructure: fetchQuery.bodyStructure ? structure : undefined,
          bodyParts: fetchQuery.bodyParts
            ? new Map(fetchQuery.bodyParts.filter(p => p in parts).map(p => [p, Buffer.from(parts[p])]))
            : undefined,
        };
      });
      return client;
    });
    getConnectionPolicy.mockResolvedValue({ allowPrivateHosts: true, allowInsecureTls: true });
    resolveForConnection.mockResolvedValue({ host: '127.0.0.1', addresses: ['127.0.0.1'], servername: null });
    return { mgr: new ImapManager({ clients: new Set() }), account, requested };
  }

  it('lists an inline photo in a plain-text message', async () => {
    const { mgr, account } = serve(textWithInlinePhoto, { '1': 'here is the photo', '2': '/9j/4AAQ' });
    const body = await mgr.fetchMessageBody(account, 42, 'INBOX');
    expect(body.text).toBe('here is the photo');
    expect(body.attachments).toEqual([{
      part: '2', filename: 'IMG_0001.jpeg', type: 'image/jpeg', encoding: 'base64', size: 40000, disposition: 'inline',
    }]);
  });

  it('lists only the inline images the HTML does not reference', async () => {
    // Hand-picked Content-IDs, as PHPMailer allows: the HTML references logo-dark in angle
    // brackets and another case, logo is a prefix of it but is not referenced, and the
    // third image has an empty Content-ID, which nothing can reference.
    const image = (part, id, filename) => ({
      part, type: 'image/png', encoding: 'base64', id, size: 12,
      disposition: 'inline', dispositionParameters: { filename },
    });
    const { mgr, account } = serve({
      type: 'multipart/related',
      childNodes: [
        { part: '1', type: 'text/html', encoding: '7bit', parameters: { charset: 'utf-8' } },
        image('2', '<logo-dark>', 'logo-dark.png'),
        image('3', '<logo>', 'logo.png'),
        image('4', '<>', 'spacer.png'),
      ],
    }, { '1': '<p>hi</p><img src="cid:<LOGO-DARK>">', '2': 'iVBORw0KGgo=', '3': 'AAAA', '4': 'BBBB' });
    const body = await mgr.fetchMessageBody(account, 42, 'INBOX');
    expect(body.html).toBe('<p>hi</p><img src="data:image/png;base64,iVBORw0KGgo=">');
    expect(body.attachments.map(a => a.filename)).toEqual(['logo.png', 'spacer.png']);
  });

  // #595: whether a cid: reference left in the HTML could resolve on another fetch.
  const related = (...images) => ({
    type: 'multipart/related',
    childNodes: [
      { part: '1', type: 'text/html', encoding: '7bit', parameters: { charset: 'utf-8' } },
      ...images.map(([part, id]) => ({ part, type: 'image/png', encoding: 'base64', id, size: 12, disposition: 'inline', dispositionParameters: { filename: `${part}.png` } })),
    ],
  });

  it('is complete when a reference names a Content-ID no part has: it can never resolve', async () => {
    const { mgr, account } = serve(related(['2', '<logo@x>']), { '1': '<img src="cid:logo@x"><img src="cid:missing@x">', '2': 'iVBORw0KGgo=' });
    const body = await mgr.fetchMessageBody(account, 42, 'INBOX');
    expect(body.html).toBe('<img src="data:image/png;base64,iVBORw0KGgo="><img src="cid:missing@x">');
    expect(body.cidsComplete).toBe(true);
  });

  it('is not complete when an image the HTML references did not arrive: another fetch may get it', async () => {
    const { mgr, account } = serve(related(['2', '<logo@x>']), { '1': '<img src="cid:logo@x">' });
    const body = await mgr.fetchMessageBody(account, 42, 'INBOX');
    expect(body.html).toBe('<img src="cid:logo@x">');
    expect(body.cidsComplete).toBe(false);
  });

  it('is complete when every referenced image was embedded', async () => {
    const { mgr, account } = serve(related(['2', '<logo@x>']), { '1': '<img src="cid:logo@x">', '2': 'iVBORw0KGgo=' });
    expect((await mgr.fetchMessageBody(account, 42, 'INBOX')).cidsComplete).toBe(true);
  });

  it('lists an inline photo when the body is read from a synced message', () => {
    const body = extractBodyFromMsg({
      bodyStructure: textWithInlinePhoto,
      bodyParts: new Map([['1', Buffer.from('here is the photo')]]),
    });
    expect(body.text).toBe('here is the photo');
    expect(body.attachments.map(a => a.filename)).toEqual(['IMG_0001.jpeg']);
  });

  it('names an unnamed inline image after its type', () => {
    const body = extractBodyFromMsg({
      bodyStructure: {
        type: 'multipart/mixed',
        childNodes: [
          { part: '1', type: 'text/plain', encoding: '7bit' },
          { part: '2', type: 'image/jpeg', encoding: 'base64', id: '<a@x>' },
          { part: '3', type: 'image/svg+xml', encoding: '7bit', id: '<b@x>' },
        ],
      },
      bodyParts: new Map([['1', Buffer.from('two pictures')]]),
    });
    expect(body.attachments.map(a => a.filename)).toEqual(['image.jpg', 'image.svg']);
  });

  it('downloads a listed inline image with its own transfer encoding', async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"/>';
    const { mgr, account } = serve({
      type: 'multipart/mixed',
      childNodes: [
        { part: '1', type: 'text/plain', encoding: '7bit' },
        {
          part: '2', type: 'image/svg+xml', encoding: '7bit', id: '<s@x>',
          disposition: 'inline', dispositionParameters: { filename: 'logo.svg' },
        },
      ],
    }, { '1': 'logo attached', '2': svg });
    const buf = await mgr.fetchAttachment(account, 42, 'INBOX', '2');
    expect(buf.toString()).toBe(svg);
  });

  // #640: newsletters whose layout images are marked as attachments, or referenced inside a
  // multipart/related by Content-Location or file name rather than cid:. Each structure mirrors
  // a synthetic .eml: an HTML body with a header image and two badges, and a genuine attachment.
  describe('images the HTML shows though marked as attachments (#640)', () => {
    const PNG = 'iVBORw0KGgo=';
    const html = (part = '1') => ({ part, type: 'text/html', encoding: '7bit', parameters: { charset: 'utf-8' } });
    const attachedImage = (part, extra) => ({
      part, type: 'image/png', encoding: 'base64', size: 3000, disposition: 'attachment', ...extra,
    });
    const report = { part: '3', type: 'application/pdf', encoding: 'base64', size: 9000, disposition: 'attachment', dispositionParameters: { filename: 'invoice.pdf' } };

    it('shows a cid: image marked Content-Disposition: attachment and drops it from the list', async () => {
      const { mgr, account } = serve({
        type: 'multipart/mixed',
        childNodes: [
          { type: 'multipart/related', childNodes: [
            html('1.1'),
            attachedImage('1.2', { id: '<Header@News.Example>', dispositionParameters: { filename: 'header.png' } }),
            attachedImage('1.3', { id: 'badge%1@news.example', dispositionParameters: { filename: 'badge.png' } }),
            attachedImage('1.4', { id: '<photo@news.example>', dispositionParameters: { filename: 'photo.png' } }),
          ] },
          { ...report, part: '2' },
        ],
      }, {
        // Angle brackets and another case, and the RFC 2392 percent-encoding of a '%'.
        '1.1': '<img src="cid:<header@news.example>"><img src="cid:badge%251@news.example">',
        '1.2': PNG, '1.3': 'AAAA', '1.4': 'BBBB', '2': 'JVBERi0=',
      });
      const body = await mgr.fetchMessageBody(account, 42, 'INBOX');
      expect(body.html).toBe(`<img src="data:image/png;base64,${PNG}"><img src="data:image/png;base64,AAAA">`);
      // The image the HTML never references is a genuine attachment and stays listed.
      expect(body.attachments.map(a => a.filename)).toEqual(['photo.png', 'invoice.pdf']);
      expect(body.cidsComplete).toBe(true);
    });

    it('shows images referenced by file name or Content-Location in a multipart/related', async () => {
      const { mgr, account } = serve({
        type: 'multipart/mixed',
        childNodes: [
          { type: 'multipart/alternative', childNodes: [
            { part: '1.1', type: 'text/plain', encoding: '7bit' },
            { type: 'multipart/related', childNodes: [
              html('1.2.1'),
              { part: '1.2.2', type: 'image/png', encoding: 'base64', size: 2000, parameters: { name: 'header.png' } },
              // imapflow leaves out a Content-Location that ends the BODYSTRUCTURE, so it comes
              // from the part's MIME header.
              attachedImage('1.2.3', { dispositionParameters: { filename: 'app-store.png' } }),
              { part: '1.2.4', type: 'image/gif', encoding: 'base64', size: 900 },
              { part: '1.2.5', type: 'image/png', encoding: 'base64', size: 900, id: '<fb@news.example>', disposition: 'inline', location: 'fb.png', dispositionParameters: { filename: 'fb.png' } },
            ] },
          ] },
          { ...report, part: '2' },
        ],
      }, {
        '1.1': 'text',
        '1.2.1': '<table background="header.png"><tr><td style="background:url( \'social.gif\' )">'
          + '<img src="https://news.example/img/app-store.png?v=1&amp;w=2"><img src = fb.png></td></tr></table>',
        '1.2.2': PNG, '1.2.3': 'AAAA', '1.2.4': 'R0lG', '1.2.5': 'CCCC', '2': 'JVBERi0=',
        '1.2.3.MIME': 'Content-Type: image/png\r\nContent-Location:\r\n https://news.example/img/app-store.png?v=1&w=2\r\n\r\n',
        '1.2.4.MIME': 'Content-Type: image/gif\r\nCONTENT-LOCATION: social.gif\r\n\r\n',
      });
      const body = await mgr.fetchMessageBody(account, 42, 'INBOX');
      expect(body.html).toBe(`<table background="data:image/png;base64,${PNG}"><tr><td style="background:url( 'data:image/gif;base64,R0lG' )">`
        + '<img src="data:image/png;base64,AAAA"><img src = "data:image/png;base64,CCCC"></td></tr></table>');
      expect(body.attachments.map(a => a.filename)).toEqual(['invoice.pdf']);
      expect(body.cidsComplete).toBe(true);
      // The sanitizer keeps an embedded raster background, or the adopted header vanished.
      const { sanitizeEmail: realSanitize } = await vi.importActual('./emailSanitizer.js');
      const shown = realSanitize(body.html);
      expect(shown).toContain(`background="data:image/png;base64,${PNG}"`);
      expect(shown).toContain('url(');
      expect(shown).toContain('data:image/gif;base64,R0lG');
    });

    it('keeps a file name that is only text, a link or an alt as an attachment', async () => {
      const { mgr, account } = serve({
        type: 'multipart/related',
        childNodes: [html(), attachedImage('2', { dispositionParameters: { filename: 'chart.png' } })],
      }, { '1': '<p>See chart.png</p><a href="chart.png">chart</a><img alt="chart.png" src="https://x.example/chart.png.jpg">', '2': PNG });
      const body = await mgr.fetchMessageBody(account, 42, 'INBOX');
      expect(body.html).not.toContain('data:');
      expect(body.attachments.map(a => a.filename)).toEqual(['chart.png']);
    });

    it('matches a Content-Location only inside a multipart/related', async () => {
      const { mgr, account } = serve({
        type: 'multipart/mixed',
        childNodes: [html(), attachedImage('2', { location: 'photo.png', dispositionParameters: { filename: 'IMG_1.png' } })],
      }, { '1': '<img src="photo.png">', '2': PNG });
      const body = await mgr.fetchMessageBody(account, 42, 'INBOX');
      expect(body.html).toBe('<img src="photo.png">');
      expect(body.attachments.map(a => a.filename)).toEqual(['IMG_1.png']);
    });

    it('ignores names written as text, in a comment or in a script', async () => {
      const { mgr, account } = serve({
        type: 'multipart/related',
        childNodes: [html(), attachedImage('2', { dispositionParameters: { filename: 'chart.png' } })],
      }, {
        '1': '<p>Write src=chart.png or src="chart.png" in your template</p><!-- <img src="chart.png"> -->'
          + '<script>var i = "<img src=\'chart.png\'>";</script><style>/* chart.png */</style>',
        '2': PNG,
      });
      const body = await mgr.fetchMessageBody(account, 42, 'INBOX');
      expect(body.html).not.toContain('data:');
      expect(body.html).not.toContain('cid:');
      expect(body.attachments.map(a => a.filename)).toEqual(['chart.png']);
    });

    it('matches a file name only on a part named like an image', async () => {
      const { mgr, account } = serve({
        type: 'multipart/related',
        childNodes: [
          html(),
          attachedImage('2', { dispositionParameters: { filename: 'report.pdf' } }),
          attachedImage('3', { dispositionParameters: { filename: 'LOGO' } }),
        ],
      }, { '1': '<img src="report.pdf"><img src="LOGO">', '2': PNG, '3': 'AAAA' });
      const body = await mgr.fetchMessageBody(account, 42, 'INBOX');
      expect(body.html).toBe('<img src="report.pdf"><img src="data:image/png;base64,AAAA">');
      expect(body.attachments.map(a => a.filename)).toEqual(['report.pdf']);
    });

    it('keeps an image past the size cap as an attachment', async () => {
      const { mgr, account } = serve({
        type: 'multipart/related',
        childNodes: [html(), attachedImage('2', { id: '<big@x>', size: 6 * 1024 * 1024, dispositionParameters: { filename: 'big.png' } })],
      }, { '1': '<img src="cid:big@x"><img src="big.png">', '2': PNG });
      const body = await mgr.fetchMessageBody(account, 42, 'INBOX');
      expect(body.html).toBe('<img src="cid:big@x"><img src="big.png">');
      expect(body.attachments.map(a => a.filename)).toEqual(['big.png']);
    });

    it('cannot be reached through a guessed MailFlow Content-ID', async () => {
      const { mgr, account } = serve({
        type: 'multipart/related',
        childNodes: [html(), attachedImage('2', { dispositionParameters: { filename: 'secret.png' } })],
      }, { '1': '<img src="cid:part-2@mailflow.invalid"><img src="cid:part-2-000000000000@mailflow.invalid">', '2': PNG });
      const body = await mgr.fetchMessageBody(account, 42, 'INBOX');
      expect(body.html).not.toContain('data:');
      expect(body.attachments.map(a => a.filename)).toEqual(['secret.png']);
    });

    // A signature image and an attached photo sharing one Content-ID, as Outlook's image001.png@01D...
    // numbering makes happen across a forward: the HTML's reference is the signature's.
    it('adopts no second image for a Content-ID an inline image already has', async () => {
      const { mgr, account } = serve({
        type: 'multipart/mixed',
        childNodes: [
          { type: 'multipart/related', childNodes: [
            html('1.1'),
            { part: '1.2', type: 'image/png', encoding: 'base64', size: 900, id: '<image001.png@01D>', disposition: 'inline', dispositionParameters: { filename: 'image001.png' } },
          ] },
          { part: '2', type: 'image/jpeg', encoding: 'base64', size: 90000, id: '<image001.png@01D>', disposition: 'attachment', dispositionParameters: { filename: 'holiday.jpg' } },
          { part: '3', type: 'image/jpeg', encoding: 'base64', size: 90000, id: '<image001.png@01D>', disposition: 'attachment', dispositionParameters: { filename: 'beach.jpg' } },
        ],
      }, { '1.1': '<p>Regards</p><img src="cid:image001.png@01D">', '1.2': PNG, '2': 'AAAA', '3': 'BBBB' });
      const body = await mgr.fetchMessageBody(account, 42, 'INBOX');
      expect(body.html).toBe(`<p>Regards</p><img src="data:image/png;base64,${PNG}">`);
      expect(body.attachments.map(a => a.filename)).toEqual(['holiday.jpg', 'beach.jpg']);
    });

    it('adopts only the first of two attached images with one Content-ID', async () => {
      const { mgr, account } = serve({
        type: 'multipart/related',
        childNodes: [
          html(),
          attachedImage('2', { id: '<dup@x>', dispositionParameters: { filename: 'first.png' } }),
          attachedImage('3', { id: '<dup@x>', dispositionParameters: { filename: 'second.png' } }),
        ],
      }, { '1': '<img src="cid:dup@x">', '2': PNG, '3': 'AAAA' });
      const body = await mgr.fetchMessageBody(account, 42, 'INBOX');
      expect(body.html).toBe(`<img src="data:image/png;base64,${PNG}">`);
      expect(body.attachments.map(a => a.filename)).toEqual(['second.png']);
    });

    it('shows a photo attached outside a multipart/related that the text cites, and keeps it listed', async () => {
      const { mgr, account } = serve({
        type: 'multipart/mixed',
        childNodes: [
          html(),
          attachedImage('2', { id: '<photo@x>', type: 'image/jpeg', dispositionParameters: { filename: 'photo.jpg' } }),
        ],
      }, { '1': '<p>Here it is:</p><img src="cid:photo@x">', '2': '/9j/' });
      const body = await mgr.fetchMessageBody(account, 42, 'INBOX');
      expect(body.html).toBe('<p>Here it is:</p><img src="data:image/jpeg;base64,/9j/">');
      expect(body.attachments).toEqual([expect.objectContaining({ part: '2', filename: 'photo.jpg', shownInline: true })]);
      expect(body.inlineParts).toEqual(['2']);
    });

    // sanitizeEmail drops <body> and keeps a data: background on table tags only, so an image named
    // only there would leave the list and then vanish from the message.
    it('does not adopt an image named only where the sanitizer drops it', async () => {
      const { mgr, account } = serve({
        type: 'multipart/related',
        childNodes: [html(), attachedImage('2', { id: '<bg@x>', dispositionParameters: { filename: 'bg.png' } })],
      }, {
        '1': '<body background="cid:bg@x" style="background:url(cid:bg@x)"><div background="cid:bg@x"><iframe src="cid:bg@x"></iframe><p>Hi</p></div></body>',
        '2': PNG,
      });
      const body = await mgr.fetchMessageBody(account, 42, 'INBOX');
      expect(body.attachments.map(a => a.filename)).toEqual(['bg.png']);
      expect(body.inlineParts).toEqual([]);
    });

    it('ignores references inside raw-text and never-rendered elements, declarations and processing instructions', async () => {
      const hidden = [
        '<textarea><img src="cid:a@x"></textarea>',
        '<title><img src="cid:a@x"></title>',
        '<xmp><img src="cid:a@x"></xmp>',
        '<noscript><img src="cid:a@x"></noscript>',
        '<noembed><img src="cid:a@x"></noembed>',
        '<noframes><img src="cid:a@x"></noframes>',
        '<iframe srcdoc="x"><img src="cid:a@x"></iframe>',
        '<!x <img src="cid:a@x">',
        '<?php <img src="cid:a@x"> ?>',
        '<plaintext></plaintext><img src="cid:a@x">',
        '<TEXTAREA>a</textarea >b<img src="cid:b@x"></TEXTAREA><img src="cid:b@x">',
      ];
      for (const doc of hidden) {
        const { mgr, account } = serve({
          type: 'multipart/related',
          childNodes: [html(), attachedImage('2', { id: '<a@x>', dispositionParameters: { filename: 'a.png' } })],
        }, { '1': doc, '2': PNG });
        const body = await mgr.fetchMessageBody(account, 42, 'INBOX');
        expect(body.attachments.map(a => a.filename), doc).toEqual(['a.png']);
      }
      // After the raw text ends, markup counts again.
      const { mgr, account } = serve({
        type: 'multipart/related',
        childNodes: [html(), attachedImage('2', { id: '<a@x>', dispositionParameters: { filename: 'a.png' } })],
      }, { '1': '<textarea><img src="cid:a@x"></textarea><img src="cid:a@x">', '2': PNG });
      expect((await mgr.fetchMessageBody(account, 42, 'INBOX')).attachments).toEqual([]);
    });

    it('marks a listed photo shown inline only where an <img> shows it, not a background', async () => {
      const structure = (doc) => serve({
        type: 'multipart/mixed',
        childNodes: [html(), attachedImage('2', { id: '<photo@x>', type: 'image/jpeg', dispositionParameters: { filename: 'photo.jpg' } })],
      }, { '1': doc, '2': '/9j/' });
      let { mgr, account } = structure('<table background="cid:photo@x"><tr><td>Look</td></tr></table>');
      let body = await mgr.fetchMessageBody(account, 42, 'INBOX');
      expect(body.html).toBe('<table background="data:image/jpeg;base64,/9j/"><tr><td>Look</td></tr></table>');
      expect(body.attachments).toEqual([expect.objectContaining({ filename: 'photo.jpg' })]);
      expect(body.attachments[0].shownInline).toBeUndefined();
      expect(body.inlineParts).toEqual([]);
      ({ mgr, account } = structure('<table background="cid:photo@x"><tr><td><img src=" cid:photo@x"></td></tr></table>'));
      body = await mgr.fetchMessageBody(account, 42, 'INBOX');
      expect(body.attachments[0].shownInline).toBe(true);
      expect(body.inlineParts).toEqual(['2']);
    });

    it('caps by the size the server reports, not the size= the sender wrote', async () => {
      const { mgr, account } = serve({
        type: 'multipart/related',
        childNodes: [
          html(),
          attachedImage('2', { size: 6 * 1024 * 1024, dispositionParameters: { filename: 'big.png', size: '1' } }),
          attachedImage('3', { size: 900, dispositionParameters: { filename: 'small.png', size: '99999999' } }),
        ],
      }, { '1': '<img src="big.png"><img src="small.png">', '2': PNG, '3': 'AAAA' });
      const body = await mgr.fetchMessageBody(account, 42, 'INBOX');
      expect(body.html).toBe('<img src="big.png"><img src="data:image/png;base64,AAAA">');
      expect(body.attachments.map(a => a.filename)).toEqual(['big.png']);
    });

    it('adopts an image of unknown size only by cid: from inside its multipart/related', async () => {
      const unsized = (part, extra) => ({ part, type: 'image/png', encoding: 'base64', disposition: 'attachment', ...extra });
      const { mgr, account } = serve({
        type: 'multipart/mixed',
        childNodes: [
          { type: 'multipart/related', childNodes: [
            html('1.1'),
            unsized('1.2', { id: '<logo@x>', dispositionParameters: { filename: 'logo.png' } }),
            unsized('1.3', { dispositionParameters: { filename: 'badge.png' } }),
          ] },
          unsized('2', { id: '<photo@x>', dispositionParameters: { filename: 'photo.png' } }),
        ],
      }, { '1.1': '<img src="cid:logo@x"><img src="badge.png"><img src="cid:photo@x">', '1.2': PNG, '1.3': 'AAAA', '2': 'BBBB' });
      const body = await mgr.fetchMessageBody(account, 42, 'INBOX');
      expect(body.html).toBe(`<img src="data:image/png;base64,${PNG}"><img src="badge.png"><img src="cid:photo@x">`);
      expect(body.attachments.map(a => a.filename)).toEqual(['badge.png', 'photo.png']);
    });

    it('looks up malformed percent-encoded references quickly', () => {
      const structure = {
        type: 'multipart/related',
        childNodes: [html(), attachedImage('2', { id: '<a@x>', dispositionParameters: { filename: 'a.png' } })],
      };
      // Against the same number of plain references on the same machine, not a fixed time: a busy
      // CI runner is several times slower across the board. Decoding every reference made these
      // about 40 times slower than plain ones.
      const time = (doc) => {
        const started = performance.now();
        extractBodyFromMsg({ bodyStructure: structure, bodyParts: new Map([['1', Buffer.from(doc)]]) });
        return performance.now() - started;
      };
      const plain = time('<img src="cid:zz@x">'.repeat(80_000));
      for (const doc of ['<img src="cid:%E0%A4%A">'.repeat(80_000), Array.from({ length: 80_000 }, (_, i) => `<img src="cid:%E0%A4%41${i}">`).join('')]) {
        expect(time(doc)).toBeLessThan(plain * 8 + 100);
      }
    });

    it('fetches an attached image only once the HTML is known to show it', async () => {
      const { mgr, account, requested } = serve({
        type: 'multipart/related',
        childNodes: [
          html(),
          attachedImage('7', { id: '<a@x>', dispositionParameters: { filename: 'a.png' } }),
          attachedImage('8', { id: '<b@x>', dispositionParameters: { filename: 'b.png' } }),
        ],
      }, { '1': '<img src="cid:a@x">', '7': PNG, '8': 'AAAA' });
      const body = await mgr.fetchMessageBody(account, 42, 'INBOX');
      expect(body.html).toBe(`<img src="data:image/png;base64,${PNG}">`);
      expect(body.attachments.map(a => a.filename)).toEqual(['b.png']);
      expect(requested).toContain('7');
      expect(requested).not.toContain('8');
    });

    it('is not complete when an adopted image did not arrive', async () => {
      const { mgr, account } = serve({
        type: 'multipart/related',
        childNodes: [html(), attachedImage('7', { location: 'a.png' })],
      }, { '1': '<img src="a.png">' });
      const body = await mgr.fetchMessageBody(account, 42, 'INBOX');
      expect(body.html).toMatch(/^<img src="cid:part-7-[0-9a-f]{12}@mailflow\.invalid">$/);
      expect(body.cidsComplete).toBe(false);
      expect(body.attachments).toEqual([]);
    });

    it('turns references by name into cid: in a synced body, so opening it embeds them', () => {
      const body = extractBodyFromMsg({
        bodyStructure: {
          type: 'multipart/related',
          childNodes: [
            html(),
            { part: '2', type: 'image/png', encoding: 'base64', size: 900, parameters: { name: 'logo.png' } },
            attachedImage('3', { id: '<x@y>', dispositionParameters: { filename: 'x.png' } }),
          ],
        },
        bodyParts: new Map([['1', Buffer.from('<img src="logo.png"><img src="cid:x@y">')]]),
      });
      expect(body.html).toMatch(/^<img src="cid:part-2-[0-9a-f]{12}@mailflow\.invalid"><img src="cid:x@y">$/);
      expect(body.attachments).toEqual([]);
    });

    it('leaves a synced body whose related image has no known Content-Location to the body fetch', () => {
      const structure = {
        type: 'multipart/related',
        childNodes: [html(), { part: '2', type: 'image/png', encoding: 'base64' }],
      };
      const body = extractBodyFromMsg({ bodyStructure: structure, bodyParts: new Map([['1', Buffer.from('<img src="https://x.example/a.png">')]]) });
      expect(body.deferred).toBe(true);
      const known = extractBodyFromMsg({
        bodyStructure: { ...structure, childNodes: [html(), { part: '2', type: 'image/png', encoding: 'base64', size: 900, location: 'https://x.example/a.png' }] },
        bodyParts: new Map([['1', Buffer.from('<img src="https://x.example/a.png">')]]),
      });
      expect(known.deferred).toBe(false);
      expect(known.html).toMatch(/^<img src="cid:part-2-[0-9a-f]{12}@mailflow\.invalid">$/);
      // Nothing for a Content-Location to answer: no image URL, or only resolved ones.
      for (const doc of ['<p>No images</p>', '<img src="data:image/png;base64,AA"><img src="cid:x@y">', '<p>src="a.png"</p>']) {
        expect(extractBodyFromMsg({ bodyStructure: structure, bodyParts: new Map([['1', Buffer.from(doc)]]) }).deferred).toBe(false);
      }
    });

    it('reads a Content-Location from a MIME header, folded or not', () => {
      expect(contentLocationFromMimeHeader(Buffer.from('Content-Type: image/png\r\ncontent-location:   a/b.png  \r\n\r\n'))).toBe('a/b.png');
      expect(contentLocationFromMimeHeader(Buffer.from('Content-Location:\r\n\thttps://x.example/a.png\r\n'))).toBe('https://x.example/a.png');
      expect(contentLocationFromMimeHeader(Buffer.from('Content-Type: image/png\r\n'))).toBe('');
      expect(contentLocationFromMimeHeader(undefined)).toBe('');
    });

    it('leaves the sync-time attachment list as before: the body is not known there', () => {
      const atts = attachmentsFromStructure({
        bodyStructure: {
          type: 'multipart/related',
          childNodes: [html(), attachedImage('2', { id: '<x@y>', dispositionParameters: { filename: 'x.png' } })],
        },
      });
      expect(atts.map(a => a.filename)).toEqual(['x.png']);
    });

    // Shapes still broken in 4.0.3 (#640): a layout image outside any multipart/related named by
    // file name, sent as application/octet-stream or with no type, cited as cid: with its file
    // name, or typed image/x-png or another alias.
    it('shows an attached image outside a multipart/related that the HTML names by file name, and keeps it listed', async () => {
      for (const extra of [{ disposition: 'attachment' }, { disposition: 'inline' }, { disposition: undefined }]) {
        const { mgr, account } = serve({
          type: 'multipart/mixed',
          childNodes: [
            html(),
            attachedImage('2', { type: 'image/jpeg', ...extra, dispositionParameters: { filename: 'hdr.jpg' } }),
            { ...report },
          ],
        }, { '1': '<table><tr><td background="hdr.jpg"><img src="HDR.JPG"><img src=hdr.jpg></td></tr></table>', '2': '/9j/', '3': 'JVBERi0=' });
        const body = await mgr.fetchMessageBody(account, 42, 'INBOX');
        // A file name is matched exactly, as a URL: HDR.JPG is another file.
        expect(body.html).toBe('<table><tr><td background="data:image/jpeg;base64,/9j/"><img src="HDR.JPG"><img src="data:image/jpeg;base64,/9j/"></td></tr></table>');
        expect(body.attachments).toEqual([
          expect.objectContaining({ part: '2', filename: 'hdr.jpg', shownInline: true }),
          expect.objectContaining({ filename: 'invoice.pdf' }),
        ]);
        expect(body.attachments[1].shownInline).toBeUndefined();
        expect(body.inlineParts).toEqual(['2']);
        expect(body.cidsComplete).toBe(true);
      }
    });

    it('leaves an attached image the HTML outside a multipart/related never names listed and unshown', async () => {
      const { mgr, account } = serve({
        type: 'multipart/mixed',
        childNodes: [html(), attachedImage('2', { type: 'image/jpeg', dispositionParameters: { filename: 'holiday.jpg' } })],
      }, { '1': '<p>See holiday.jpg</p><img src="https://x.example/holiday.jpg">', '2': '/9j/' });
      const body = await mgr.fetchMessageBody(account, 42, 'INBOX');
      expect(body.html).not.toContain('data:');
      expect(body.attachments).toEqual([expect.objectContaining({ filename: 'holiday.jpg' })]);
      expect(body.attachments[0].shownInline).toBeUndefined();
      expect(body.inlineParts).toEqual([]);
    });

    it('shows an application/octet-stream or untyped part named like an image, typed by its bytes', async () => {
      const octet = (part, extra) => ({ part, type: 'application/octet-stream', encoding: 'base64', size: 3000, ...extra });
      const { mgr, account } = serve({
        type: 'multipart/mixed',
        childNodes: [
          { type: 'multipart/related', childNodes: [
            html('1.1'),
            // Inline, with a Content-ID: an inline image.
            octet('1.2', { id: '<hdr@x>', disposition: 'inline', dispositionParameters: { filename: 'hdr.JPG' } }),
            // Marked as an attachment, with a Content-ID.
            octet('1.3', { id: '<badge@x>', disposition: 'attachment', dispositionParameters: { filename: 'badge.png' } }),
            // No type at all.
            octet('1.4', { type: '', id: '<icon@x>', disposition: 'attachment', parameters: { name: 'icon.gif' } }),
          ] },
          // A real file sent as application/octet-stream is still a file.
          octet('2', { id: '<doc@x>', disposition: 'attachment', dispositionParameters: { filename: 'notes.bin' } }),
          octet('3', { disposition: 'attachment', dispositionParameters: { filename: 'scan.webp' } }),
        ],
      }, {
        '1.1': '<img src="cid:hdr@x"><table background="cid:badge@x"><tr><td style="background:url(cid:icon@x)"><img src="cid:doc@x"></td></tr></table>',
        '1.2': '/9j/', '1.3': PNG, '1.4': 'R0lGODlh', '2': 'AAAA', '3': 'UklGRgAAAABXRUJQ',
      });
      const body = await mgr.fetchMessageBody(account, 42, 'INBOX');
      expect(body.html).toBe(`<img src="data:image/jpeg;base64,/9j/"><table background="data:image/png;base64,${PNG}">`
        + '<tr><td style="background:url(data:image/gif;base64,R0lGODlh)"><img src="cid:doc@x"></td></tr></table>');
      expect(body.attachments.map(a => a.filename)).toEqual(['notes.bin', 'scan.webp']);
      expect(body.cidsComplete).toBe(true);
      const { sanitizeEmail: realSanitize } = await vi.importActual('./emailSanitizer.js');
      expect(realSanitize(body.html)).toContain(`background="data:image/png;base64,${PNG}"`);
    });

    it('lists an inline application/octet-stream image the HTML never references', async () => {
      const { mgr, account } = serve({
        type: 'multipart/mixed',
        childNodes: [html(), { part: '2', type: 'application/octet-stream', encoding: 'base64', size: 3000, id: '<p@x>', disposition: 'inline', dispositionParameters: { filename: 'photo.jpeg' } }],
      }, { '1': '<p>Hi</p>', '2': '/9j/' });
      const body = await mgr.fetchMessageBody(account, 42, 'INBOX');
      expect(body.attachments).toEqual([expect.objectContaining({ part: '2', filename: 'photo.jpeg', type: 'application/octet-stream' })]);
    });

    it('resolves a cid: that is an image part\'s file name rather than its Content-ID', async () => {
      const { mgr, account } = serve({
        type: 'multipart/mixed',
        childNodes: [
          { type: 'multipart/related', childNodes: [
            html('1.1'),
            // M: another Content-ID, inline.
            { part: '1.2', type: 'image/jpeg', encoding: 'base64', size: 900, id: '<0123@mailer>', disposition: 'inline', dispositionParameters: { filename: 'hdr.jpg' } },
            // M: another Content-ID, marked as an attachment.
            attachedImage('1.3', { id: '<4567@mailer>', dispositionParameters: { filename: 'Badge.png' } }),
            // N: no Content-ID.
            { part: '1.4', type: 'image/gif', encoding: 'base64', size: 900, disposition: 'inline', dispositionParameters: { filename: 'spacer gif.gif' } },
          ] },
          // N, outside a multipart/related: shown and still listed.
          attachedImage('2', { type: 'image/jpeg', dispositionParameters: { filename: 'photo.jpg' } }),
        ],
      }, {
        // Case, angle brackets and percent-encoding as for a Content-ID.
        '1.1': '<img src="cid:HDR.jpg"><img src="cid:<badge.png>"><img src="cid:spacer%20gif.gif"><img src="cid:photo.jpg">',
        '1.2': '/9j/', '1.3': PNG, '1.4': 'R0lG', '2': 'BBBB',
      });
      const body = await mgr.fetchMessageBody(account, 42, 'INBOX');
      expect(body.html).toBe(`<img src="data:image/jpeg;base64,/9j/"><img src="data:image/png;base64,${PNG}">`
        + '<img src="data:image/gif;base64,R0lG"><img src="data:image/jpeg;base64,BBBB">');
      expect(body.attachments).toEqual([expect.objectContaining({ part: '2', filename: 'photo.jpg', shownInline: true })]);
      expect(body.cidsComplete).toBe(true);
    });

    it('leaves a cid: file name two image parts share, or one a Content-ID answers, as it is', async () => {
      const { mgr, account } = serve({
        type: 'multipart/related',
        childNodes: [
          html(),
          attachedImage('2', { id: '<a@x>', dispositionParameters: { filename: 'logo.png' } }),
          attachedImage('3', { id: '<b@x>', dispositionParameters: { filename: 'LOGO.png' } }),
          // Its Content-ID is another image's file name: the Content-ID wins.
          attachedImage('4', { id: '<pic.png>', dispositionParameters: { filename: 'one.png' } }),
          attachedImage('5', { id: '<c@x>', dispositionParameters: { filename: 'pic.png' } }),
        ],
      }, { '1': '<img src="cid:logo.png"><img src="cid:pic.png">', '2': PNG, '3': 'AAAA', '4': 'BBBB', '5': 'CCCC' });
      const body = await mgr.fetchMessageBody(account, 42, 'INBOX');
      expect(body.html).toBe('<img src="cid:logo.png"><img src="data:image/png;base64,BBBB">');
      expect(body.attachments.map(a => a.filename)).toEqual(['logo.png', 'LOGO.png', 'pic.png']);
    });

    it('builds a data: URI the sanitizer keeps from image/jpg, image/x-png and other aliases', async () => {
      const { mgr, account } = serve({
        type: 'multipart/related',
        childNodes: [
          html(),
          { part: '2', type: 'IMAGE/JPG', encoding: 'base64', size: 900, id: '<a@x>', disposition: 'inline' },
          { part: '3', type: 'image/x-png', encoding: 'base64', size: 900, id: '<b@x>' },
          attachedImage('4', { type: 'image/pjpeg', id: '<c@x>', dispositionParameters: { filename: 'c.jpg' } }),
          attachedImage('5', { type: 'image/x-ms-bmp', id: '<d@x>', dispositionParameters: { filename: 'd.bmp' } }),
        ],
      }, {
        '1': '<table background="cid:a@x"><tr><td background="cid:b@x"></td><td background="cid:c@x"></td><th background="cid:d@x"></th></tr></table>',
        '2': '/9j/', '3': PNG, '4': 'AAAA', '5': 'Qk0=',
      });
      const body = await mgr.fetchMessageBody(account, 42, 'INBOX');
      const { sanitizeEmail: realSanitize } = await vi.importActual('./emailSanitizer.js');
      const shown = realSanitize(body.html);
      for (const uri of ['data:image/jpeg;base64,/9j/', `data:image/png;base64,${PNG}`, 'data:image/jpeg;base64,AAAA', 'data:image/bmp;base64,Qk0=']) {
        expect(shown).toContain(`background="${uri}"`);
      }
      expect(body.attachments).toEqual([]);
    });

    it('still matches a file name in a synced body outside a multipart/related only once its size is known', () => {
      const structure = (size) => ({
        type: 'multipart/mixed',
        childNodes: [html(), { part: '2', type: 'application/octet-stream', encoding: 'base64', size, disposition: 'attachment', dispositionParameters: { filename: 'hdr.jpg' } }],
      });
      const doc = new Map([['1', Buffer.from('<img src="hdr.jpg">')]]);
      expect(extractBodyFromMsg({ bodyStructure: structure(900), bodyParts: doc }).html).toMatch(/^<img src="cid:part-2-[0-9a-f]{12}@mailflow\.invalid">$/);
      expect(extractBodyFromMsg({ bodyStructure: structure(0), bodyParts: doc }).html).toBe('<img src="hdr.jpg">');
    });

    // An HTML page, an SVG and a PDF, each sent as application/octet-stream (or untyped) and named
    // like a PNG: what the HTML names them is not shown, and they stay files to download.
    it('keeps a part named like an image whose bytes are not one a file, in a multipart/related or not', async () => {
      const notImages = {
        html: Buffer.from('<html><body>Hi</body></html>').toString('base64'),
        svg: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>x()</script></svg>').toString('base64'),
        pdf: Buffer.from('%PDF-1.4\n%x\n').toString('base64'),
      };
      const octet = (part, name, extra) => ({ part, type: 'application/octet-stream', encoding: 'base64', size: 900, disposition: 'attachment', dispositionParameters: { filename: name }, ...extra });
      for (const [kind, bytes] of Object.entries(notImages)) {
        for (const related of [true, false]) {
          const parts = [
            html(related ? '1.1' : '1'),
            octet(related ? '1.2' : '2', 'scan.png'),
            octet(related ? '1.3' : '3', 'logo.png', { id: '<logo@x>' }),
            // Inline with a Content-ID: walked as an inline image, so it is listed again.
            octet(related ? '1.4' : '4', 'icon.png', { id: '<icon@x>', disposition: 'inline', type: '' }),
          ];
          const n = (p) => (related ? `1.${p}` : String(p));
          const { mgr, account } = serve(related ? { type: 'multipart/related', childNodes: parts } : { type: 'multipart/mixed', childNodes: parts }, {
            [n(1)]: '<img src="scan.png"><img src="cid:logo@x"><img src="cid:icon@x">',
            [n(2)]: bytes, [n(3)]: bytes, [n(4)]: bytes,
          });
          const body = await mgr.fetchMessageBody(account, 42, 'INBOX');
          const label = `${kind} ${related ? 'related' : 'mixed'}`;
          expect(body.html, label).not.toContain('data:');
          expect(body.attachments.map(a => a.filename).sort(), label).toEqual(['icon.png', 'logo.png', 'scan.png']);
          expect(body.attachments.every(a => !a.shownInline && a.type === 'application/octet-stream'), label).toBe(true);
          expect(body.inlineParts, label).toEqual([]);
          // A part that will never be an image is no reason to fetch the body again.
          expect(body.cidsComplete, label).toBe(true);
        }
      }
    });

    it('drops a related part named like an image from the list only once its bytes are one', async () => {
      const { mgr, account } = serve({
        type: 'multipart/related',
        childNodes: [html(), { part: '2', type: 'application/octet-stream', encoding: 'base64', size: 900, disposition: 'attachment', dispositionParameters: { filename: 'hdr.png' } }, report],
      }, { '1': '<img src="hdr.png">', '2': 'R0lGODlhAQABAAAAACw=', '3': 'JVBERi0=' });
      const body = await mgr.fetchMessageBody(account, 42, 'INBOX');
      // Named .png, but a GIF: shown as what it is.
      expect(body.html).toBe('<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">');
      expect(body.attachments.map(a => a.filename)).toEqual(['invoice.pdf']);
    });

    // Quoted-printable image bytes read like QP text (=3D, =D0), which counted the image as missing:
    // the body was never marked settled and every view fetched it again.
    it('embeds a quoted-printable image as its decoded bytes, and counts the fetch complete', async () => {
      const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('=\u00d0\u00d1 rest of a picture')]);
      const qp = [...png].map(b => (b >= 33 && b <= 126 && b !== 61 ? String.fromCharCode(b) : `=${b.toString(16).toUpperCase().padStart(2, '0')}`)).join('');
      for (const type of ['image/png', 'application/octet-stream']) {
        const { mgr, account } = serve({
          type: 'multipart/related',
          childNodes: [html(), { part: '2', type, encoding: 'quoted-printable', size: 900, id: '<q@x>', disposition: 'inline', dispositionParameters: { filename: 'q.png' } }],
        }, { '1': '<img src="cid:q@x">', '2': qp });
        const body = await mgr.fetchMessageBody(account, 42, 'INBOX');
        expect(body.html, type).toBe(`<img src="data:image/png;base64,${png.toString('base64')}">`);
        expect(body.cidsComplete, type).toBe(true);
        expect(body.attachments, type).toEqual([]);
      }
    });

    it('settles a body whose image part holds text, rather than fetching it again on every view', async () => {
      const { mgr, account } = serve({
        type: 'multipart/related',
        childNodes: [html(), { part: '2', type: 'image/svg+xml', encoding: 'quoted-printable', size: 900, id: '<s@x>', disposition: 'inline' }],
      }, { '1': '<img src="cid:s@x">', '2': '<svg xmlns=3D"http://www.w3.org/2000/svg"></svg>' });
      const body = await mgr.fetchMessageBody(account, 42, 'INBOX');
      expect(body.html).toBe('<img src="cid:s@x">');
      expect(body.cidsComplete).toBe(true);
    });

    it('lists an unreferenced inline part named like an image but holding a PDF once', async () => {
      const { mgr, account } = serve({
        type: 'multipart/mixed',
        childNodes: [html(), { part: '2', type: 'application/octet-stream', encoding: 'base64', size: 900, id: '<s@x>', disposition: 'inline', dispositionParameters: { filename: 'scan.png' } }],
      }, { '1': '<p>Scan attached</p>', '2': Buffer.from('%PDF-1.4').toString('base64') });
      const body = await mgr.fetchMessageBody(account, 42, 'INBOX');
      expect(body.attachments.map(a => a.filename)).toEqual(['scan.png']);
    });

    it('stays fast on cid: file name references', () => {
      const structure = {
        type: 'multipart/mixed',
        childNodes: [html(), ...Array.from({ length: 200 }, (_, i) => attachedImage(String(i + 2), { dispositionParameters: { filename: `${'n'.repeat(2000)}${i}.png` } }))],
      };
      const time = (doc) => {
        const started = performance.now();
        extractBodyFromMsg({ bodyStructure: structure, bodyParts: new Map([['1', Buffer.from(doc)]]) });
        return performance.now() - started;
      };
      // Against plain image URLs of the same size on the same machine.
      const plain = time('<img src="https://x.example/a.png">'.repeat(10_000));
      for (const doc of [
        '<img src="cid:nnnnnnnnnnnnnnnnnnnnnnnnn.png">'.repeat(10_000),
        `<img src="cid:${'%41'.repeat(100_000)}">`,
        Array.from({ length: 10_000 }, (_, i) => `<img src="cid:${i}.png">`).join(''),
        `<img src="cid:${' '.repeat(300_000)}`,
      ]) {
        expect(time(doc)).toBeLessThan(plain * 8 + 100);
      }
    });

    it('stays fast on hostile HTML and names', () => {
      const names = Array.from({ length: 200 }, (_, i) => `${'a'.repeat(2000)}${i}`);
      const structure = {
        type: 'multipart/related',
        childNodes: [html(), ...names.map((name, i) => attachedImage(String(i + 2), { location: `b${'a'.repeat(1999)}`, dispositionParameters: { filename: name } }))],
      };
      const hostile = [
        'a'.repeat(1_000_000),
        `src=${' '.repeat(500_000)}"${'a'.repeat(500_000)}`,
        `src="${'src="'.repeat(200_000)}`,
        `url(${'('.repeat(500_000)}`,
      ];
      for (const doc of hostile) {
        const started = performance.now();
        extractBodyFromMsg({ bodyStructure: structure, bodyParts: new Map([['1', Buffer.from(doc)]]) });
        expect(performance.now() - started).toBeLessThan(2000);
      }
    });
  });
});

// ── _shouldAutoBackfillOnConnect — auto-backfill gate (#354) ──────────────────
// The gate itself was always correct; #354 was the connect flow evaluating it
// AFTER the initial INBOX sync inserted rows. These lock the gate contract:
// providers without the flag always backfill; PurelyMail backfills only when the
// account is genuinely empty (which connectAccount now captures pre-sync).

describe('_shouldAutoBackfillOnConnect (#354)', () => {
  const gate = acct => ImapManager.prototype._shouldAutoBackfillOnConnect.call({}, acct);
  beforeEach(() => vi.clearAllMocks());

  it('always backfills a provider without autoBackfillExistingOnConnect:false, without a DB check', async () => {
    await expect(gate({ imap_host: 'mail.example.com', id: 'a1' })).resolves.toBe(true);
    expect(query).not.toHaveBeenCalled();
  });

  it('backfills a fresh PurelyMail account with no cached messages', async () => {
    query.mockResolvedValueOnce({ rows: [] });
    await expect(gate({ imap_host: 'imap.purelymail.com', id: 'a1' })).resolves.toBe(true);
  });

  it('skips backfill for a PurelyMail account that already has cached messages', async () => {
    query.mockResolvedValueOnce({ rows: [{ exists: 1 }] });
    await expect(gate({ imap_host: 'imap.purelymail.com', id: 'a1' })).resolves.toBe(false);
  });
});

// ── #360: 'error' listener attached before connect() ─────────────────────────
// An ImapFlow 'error' emitted during the connection handshake (e.g. a socket timeout,
// raised from a detached timer callback) with no listener is an unhandled EventEmitter
// error — Node throws and the whole process dies, taking every account down, not just the
// one connecting. connectAccount must therefore register its 'error' handler BEFORE it
// awaits connect(). This test locks in that ordering: it inspects listenerCount('error')
// at the exact moment connect() is invoked and confirms a handshake-time emission is
// absorbed rather than thrown.
describe("connectAccount attaches 'error' before connect (#360)", () => {
  beforeEach(() => vi.clearAllMocks());

  it('has an error listener at connect() time and absorbs a handshake error', async () => {
    let errorListenersAtConnect = -1;
    let emitThrew = false;

    ImapFlow.mockImplementation(function () {
      const client = new EventEmitter();
      client.connect = vi.fn(() => {
        errorListenersAtConnect = client.listenerCount('error');
        // Simulate a transport 'error' during the handshake. With the listener already
        // attached this is a logged no-op; without it, emit() throws synchronously —
        // which is exactly the process-killing #360 crash.
        try { client.emit('error', new Error('Socket timeout')); } catch { emitThrew = true; }
        return Promise.resolve();
      });
      client.logout = vi.fn(() => Promise.resolve());
      client.close = vi.fn();
      return client;
    });

    // PurelyMail host: preferFreshBodyFetch skips the pool pre-warm and its private
    // acquirePooledClient (which would build a second mock client), keeping this test to
    // the single connectAccount code path under test.
    getConnectionPolicy.mockResolvedValue({ allowPrivateHosts: true, allowInsecureTls: true });
    resolveForConnection.mockResolvedValue({ host: '127.0.0.1', addresses: ['127.0.0.1'], servername: null });
    query.mockResolvedValue({ rows: [] });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const mgr = new ImapManager(null);
    clearInterval(mgr._healthCheckTimer);
    clearInterval(mgr._snippetSchedulerTimer);
    // Stub the post-connect fan-out — this test asserts only the listener-ordering
    // invariant, not folder/message sync behavior.
    mgr.disconnectAccount = vi.fn(() => Promise.resolve());
    mgr._attachIdleListeners = vi.fn();
    mgr.syncFolders = vi.fn(() => Promise.resolve());
    mgr.syncMessages = vi.fn(() => Promise.resolve());
    mgr._shouldAutoBackfillOnConnect = vi.fn(() => Promise.resolve(false));
    mgr.backfillAllFolders = vi.fn(() => Promise.resolve());
    mgr._startSyncInterval = vi.fn();
    mgr.broadcast = vi.fn();

    const acct = { id: 1, user_id: 1, imap_host: 'imap.purelymail.com', imap_port: 993, imap_tls: true, auth_user: 'u', auth_pass: 'enc' };
    const ok = await mgr.connectAccount(acct);

    expect(ok).toBe(true);
    expect(ImapFlow).toHaveBeenCalledTimes(1);
    expect(errorListenersAtConnect).toBeGreaterThanOrEqual(1);
    expect(emitThrew).toBe(false);
  });
});

// An OAuth account whose refresh failed for good retries a stale token on every tick. With the
// refresh failure remembered, the rejection takes the long auth backoff (#674); without it,
// a rejection right after a new token stays on the short path, as before.
describe('connectAccount: the auth backoff for an OAuth account with a dead refresh', () => {
  const setup = () => {
    resolveForConnection.mockReset().mockRejectedValue(new Error('AUTHENTICATE failed.'));
    getConnectionPolicy.mockResolvedValue({ allowPrivateHosts: true, allowInsecureTls: false });
    query.mockReset().mockResolvedValue({ rows: [] });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const mgr = new ImapManager(null);
    clearInterval(mgr._healthCheckTimer);
    clearInterval(mgr._snippetSchedulerTimer);
    mgr.disconnectAccount = vi.fn(() => Promise.resolve());
    mgr.broadcast = vi.fn();
    return mgr;
  };
  const acct = { id: 'acct-dead-refresh', user_id: 'u1', email_address: 'me@outlook.com', oauth_provider: 'microsoft', imap_host: 'outlook.office365.com', imap_port: 993, imap_tls: true, auth_user: 'me@outlook.com' };
  afterEach(() => { clearRefreshFailure(acct.id); vi.restoreAllMocks(); });

  it('arms the long auth backoff when the refresh is known to be dead', async () => {
    const mgr = setup();
    noteRefreshFailure(acct.id, { code: 'oauth_reauth', detail: 'AADSTS70008: expired' });
    const before = Date.now();
    expect(await mgr.connectAccount(acct)).toBe(false);
    expect(mgr._connectCooldown.get(acct.id)?.until).toBeGreaterThanOrEqual(before + 5 * 60 * 1000);
  });

  it('does not, for the same rejection with no refresh failure remembered', async () => {
    const mgr = setup();
    expect(await mgr.connectAccount(acct)).toBe(false);
    expect(mgr._connectCooldown.has(acct.id)).toBe(false);
  });
});

// A host the address check refuses (or an OAuth refresh that fails) used to throw before the
// try that releases the in-progress lock: the account stayed "connecting" until a restart.
describe('connectAccount when the host is refused', () => {
  it('releases the lock and records the error, so the next attempt runs', async () => {
    resolveForConnection.mockReset().mockRejectedValue(new Error('Host cannot be a private or reserved IP address'));
    getConnectionPolicy.mockResolvedValue({ allowPrivateHosts: false, allowInsecureTls: false });
    query.mockReset().mockResolvedValue({ rows: [] });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const mgr = new ImapManager(null);
    clearInterval(mgr._healthCheckTimer);
    clearInterval(mgr._snippetSchedulerTimer);
    mgr.disconnectAccount = vi.fn(() => Promise.resolve());
    mgr.broadcast = vi.fn();
    const acct = { id: 'acct-refused', user_id: 'u1', imap_host: '2130706433', imap_port: 993, imap_tls: true, auth_user: 'u', auth_pass: 'enc' };

    expect(await mgr.connectAccount(acct)).toBe(false);
    expect(mgr.connectingAccounts.has(acct.id)).toBe(false);
    expect(query.mock.calls.some(([sql, params]) => /SET sync_error/.test(sql) && /private or reserved/.test(params[0]))).toBe(true);
    // Not "Already connecting": the second attempt reaches the host check again.
    expect(await mgr.connectAccount(acct)).toBe(false);
    expect(resolveForConnection).toHaveBeenCalledTimes(2);
  });
});

describe('account error reporting: transient failures must not paint the account red', () => {
  const account = { id: 'acct-1', user_id: 'u1', email_address: 'a@example.com' };
  const ctx = () => ({ _syncErrorState: new Map(), _accountErrorStreak: new Map(), broadcast: vi.fn() });

  beforeEach(() => { query.mockReset(); query.mockResolvedValue({ rows: [] }); });

  it('says nothing on a single connection refusal', async () => {
    // The defect: a provider that refuses every few minutes and reconnects 45s later left the
    // account showing a connection error 10-15% of the time, permanently, for something the
    // user could do nothing about and that always healed itself.
    const self = ctx();
    await ImapManager.prototype._recordAccountError.call(self, account, 'Connection not available');
    expect(query).not.toHaveBeenCalled();
    expect(self.broadcast).not.toHaveBeenCalled();
  });

  it('reports once a refusal repeats, because that is a real outage', async () => {
    const self = ctx();
    await ImapManager.prototype._recordAccountError.call(self, account, 'Connection not available');
    await ImapManager.prototype._recordAccountError.call(self, account, 'Connection not available');
    expect(query).toHaveBeenCalledTimes(1);
    expect(self.broadcast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'account_error', accountId: 'acct-1' }), 'u1');
  });

  it('a success between refusals resets the run, so routine pushback never accumulates', async () => {
    // Without this an account that refuses once an hour would surface an error on the second
    // hour, having been perfectly healthy in between.
    const self = ctx();
    await ImapManager.prototype._recordAccountError.call(self, account, 'Connection not available');
    await ImapManager.prototype._clearAccountError.call(self, account);
    await ImapManager.prototype._recordAccountError.call(self, account, 'Connection not available');
    expect(self.broadcast).not.toHaveBeenCalled();
  });

  it('clearing resets the run even when nothing was ever surfaced', async () => {
    const self = ctx();
    await ImapManager.prototype._recordAccountError.call(self, account, 'Connection not available');
    expect(self._accountErrorStreak.get('acct-1')).toBe(1);
    await ImapManager.prototype._clearAccountError.call(self, account);
    expect(self._accountErrorStreak.has('acct-1')).toBe(false);
  });

  it.each([
    'Invalid credentials',
    'AUTHENTICATIONFAILED',
    'getaddrinfo ENOTFOUND imap.example.com',
    'certificate has expired',
  ])('reports %s immediately, because it will never heal on its own', async detail => {
    const self = ctx();
    await ImapManager.prototype._recordAccountError.call(self, account, detail);
    expect(self.broadcast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'account_error', error: detail }), 'u1');
  });

  it('still de-duplicates once an error has been surfaced', async () => {
    const self = ctx();
    for (let i = 0; i < 4; i++) {
      await ImapManager.prototype._recordAccountError.call(self, account, 'Connection not available');
    }
    expect(query).toHaveBeenCalledTimes(1);
    expect(self.broadcast).toHaveBeenCalledTimes(1);
  });

  it('a persistent outage surfaces within one retry, not never', async () => {
    // The deferral must not be able to swallow a genuine failure: every retry re-enters here.
    const self = ctx();
    let surfaced = 0;
    for (let attempt = 1; attempt <= 3; attempt++) {
      await ImapManager.prototype._recordAccountError.call(self, account, 'Connection not available');
      surfaced = self.broadcast.mock.calls.length;
      if (attempt === 1) expect(surfaced).toBe(0);
    }
    expect(surfaced).toBe(1);
  });
});

describe('reconcileDeletes folder source', () => {
  it('considers only folders the server still advertises', async () => {
    // Second line of defence for the same loop: a stranded message row must not be able to
    // resurrect a deleted mailbox as something to open.
    query.mockReset();
    query.mockResolvedValue({ rows: [] });
    // The bare context grew one member: reconcile now consults the secondary gate first
    // (#474 round 5), and an unblocked account is this test's precondition, not its subject.
    await ImapManager.prototype.reconcileDeletes.call({ _secondaryConnectBlocked: () => null }, { id: 'acct-1', email_address: 'a@example.com' });
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('FROM folders f');
    expect(sql).toContain('f.path = m.folder');
    expect(params).toEqual(['acct-1']);
  });
});

describe('syncFolders pruning', () => {
  beforeEach(() => {
    query.mockReset();
    query.mockResolvedValue({ rows: [] });
  });

  const account = { id: 'acct-1', email_address: 'a@example.com' };

  it('deletes DB rows for folders missing from LIST (ghosts after external rename)', async () => {
    const client = {
      list: vi.fn().mockResolvedValue([
        { path: 'INBOX', name: 'INBOX', delimiter: '/' },
        { path: 'Projects-Renamed', name: 'Projects-Renamed', delimiter: '/' },
        { path: 'Projects-Renamed/Sub', name: 'Sub', delimiter: '/' },
      ]),
    };
    await ImapManager.prototype.syncFolders.call({}, account, client);

    const del = query.mock.calls.find(([sql]) => sql.includes('DELETE FROM folders'));
    expect(del).toBeTruthy();
    expect(del[0]).toContain("path != 'INBOX'");
    expect(del[1]).toEqual(['acct-1', ['INBOX', 'Projects-Renamed', 'Projects-Renamed/Sub']]);
  });

  // #914: QQ Mail lists its "Other folders" parent as \NoSelect. Attributes are case-insensitive.
  it.each(['\\Noselect', '\\NoSelect', '\\NOSELECT', '\\NonExistent', '\\nonexistent'])('stores a folder listed with %s as not selectable', async (attr) => {
    const client = { list: vi.fn().mockResolvedValue([
      { path: 'INBOX', name: 'INBOX', delimiter: '/', flags: new Set(['\\HasNoChildren']) },
      { path: 'Parent', name: 'Parent', delimiter: '/', flags: new Set([attr, '\\HasChildren']) },
    ]) };
    await ImapManager.prototype.syncFolders.call({}, account, client);
    const inserts = query.mock.calls.filter(([sql]) => sql.includes('INSERT INTO folders (account_id, path, name, delimiter, special_use, no_select)'));
    expect(inserts.map(([, p]) => [p[1], p[5]])).toEqual([['INBOX', false], ['Parent', true]]);
  });

  it('never prunes on an empty LIST response', async () => {
    const client = { list: vi.fn().mockResolvedValue([]) };
    await ImapManager.prototype.syncFolders.call({}, account, client);
    expect(query.mock.calls.some(([sql]) => sql.includes('DELETE FROM folders'))).toBe(false);
  });

  it('drops the cached messages of a folder the server no longer has', async () => {
    // The self-sustaining loop this closes: pruning the folder row but stranding its message
    // rows left reconcileDeletes (which derives its folder list from messages) opening a
    // mailbox the server had deleted. That open failed every cycle, and because it failed it
    // could never learn the messages were gone, so the rows kept the error alive forever.
    query.mockImplementation(async sql => sql.includes('DELETE FROM folders')
      ? { rows: [{ path: 'Newsletter' }], rowCount: 1 } : { rows: [], rowCount: 0 });
    const client = { list: vi.fn().mockResolvedValue([{ path: 'INBOX', name: 'INBOX', delimiter: '/' }]) };
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await ImapManager.prototype.syncFolders.call({}, account, client);

    const del = query.mock.calls.find(([sql]) => sql.includes('DELETE FROM messages'));
    expect(del).toBeTruthy();
    expect(del[1]).toEqual(['acct-1', ['Newsletter']]);
  });

  it('reports the folder and thread from the returned deletion row', async () => {
    query.mockImplementation(async sql => {
      if (sql.includes('DELETE FROM folders')) return { rows: [{ path: 'Todo' }, { path: 'Delegated' }] };
      if (sql.includes('DELETE FROM messages')) return { rows: [{ folder: 'Delegated', thread_key: 'a' }], rowCount: 1 };
      return { rows: [] };
    });
    const hook = vi.spyOn(pluginRegistry, 'runHook').mockResolvedValue([]);
    try {
      await ImapManager.prototype.syncFolders.call({}, account, { list: async () => [{ path: 'INBOX' }] });
      expect(query.mock.calls.find(([sql]) => sql.includes('DELETE FROM messages'))[0]).toContain('RETURNING folder, thread_key');
      expect(hook.mock.calls.filter(([name]) => name === 'messageRowsDeleted')).toEqual([
        ['messageRowsDeleted', { account, folder: 'Delegated', threadKeys: ['a'] }],
      ]);
    } finally { hook.mockRestore(); }
  });

  it('touches no message rows when no folder was pruned', async () => {
    query.mockImplementation(async () => ({ rows: [], rowCount: 0 }));
    const client = { list: vi.fn().mockResolvedValue([{ path: 'INBOX', name: 'INBOX', delimiter: '/' }]) };
    await ImapManager.prototype.syncFolders.call({}, account, client);
    expect(query.mock.calls.some(([sql]) => sql.includes('DELETE FROM messages'))).toBe(false);
  });

  it('never deletes messages on an empty LIST, because nothing was pruned', async () => {
    const client = { list: vi.fn().mockResolvedValue([]) };
    await ImapManager.prototype.syncFolders.call({}, account, client);
    expect(query.mock.calls.some(([sql]) => sql.includes('DELETE FROM messages'))).toBe(false);
  });

  it('still upserts every listed folder before pruning', async () => {
    const client = {
      list: vi.fn().mockResolvedValue([
        { path: 'Archive', name: 'Archive', delimiter: '/', specialUse: '\\Archive' },
      ]),
    };
    await ImapManager.prototype.syncFolders.call({}, account, client);
    const inserts = query.mock.calls.filter(([sql]) => sql.includes('INSERT INTO folders'));
    // The listed folder + the implicit INBOX row.
    expect(inserts.length).toBe(2);
    const del = query.mock.calls.find(([sql]) => sql.includes('DELETE FROM folders'));
    expect(del[1][1]).toEqual(['Archive']);
  });
});

// ── _deleteAllInFolder — chunked, throttle-tolerant empty ─────────────────────
describe('_deleteAllInFolder — chunked delete', () => {
  const run = (client, opts) =>
    ImapManager.prototype._deleteAllInFolder.call(ImapManager.prototype, client, 'Trash', { retryBackoffMs: 0, ...opts });

  it('deletes in UID-addressed chunks of chunkSize and returns the total', async () => {
    const uids = Array.from({ length: 1200 }, (_, i) => i + 1);
    const client = {
      search: vi.fn().mockResolvedValue(uids),
      messageDelete: vi.fn().mockResolvedValue(true),
    };
    const deleted = await run(client, { chunkSize: 500 });

    expect(deleted).toBe(1200);
    expect(client.search).toHaveBeenCalledWith({ all: true }, { uid: true });
    expect(client.messageDelete).toHaveBeenCalledTimes(3); // 500 + 500 + 200
    // Every call is UID-addressed, and the chunks together cover exactly all UIDs, in order.
    const seen = [];
    for (const [range, options] of client.messageDelete.mock.calls) {
      expect(options).toEqual({ uid: true });
      seen.push(...range.split(',').map(Number));
    }
    expect(seen).toEqual(uids);
  });

  it('is a no-op when the folder is already empty', async () => {
    const client = {
      search: vi.fn().mockResolvedValue([]),
      messageDelete: vi.fn(),
    };
    const deleted = await run(client);
    expect(deleted).toBe(0);
    expect(client.messageDelete).not.toHaveBeenCalled();
  });

  it('retries a chunk once after the server declines it, then succeeds', async () => {
    const client = {
      search: vi.fn().mockResolvedValue([1, 2, 3]),
      messageDelete: vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true),
    };
    const deleted = await run(client);
    expect(deleted).toBe(3);
    expect(client.messageDelete).toHaveBeenCalledTimes(2); // one decline, one retry
  });

  it('throws with progress when a chunk keeps failing after the retry', async () => {
    const client = {
      search: vi.fn().mockResolvedValue([1, 2, 3]),
      messageDelete: vi.fn().mockResolvedValue(false),
    };
    await expect(run(client)).rejects.toThrow(/messageDelete could not be confirmed/);
    expect(client.messageDelete).toHaveBeenCalledTimes(2); // initial attempt + one retry
  });

  it('surfaces the underlying error if the retry attempt throws', async () => {
    const client = {
      search: vi.fn().mockResolvedValue([1, 2, 3]),
      messageDelete: vi.fn()
        .mockResolvedValueOnce(false)
        .mockRejectedValueOnce(new Error('Socket timeout')),
    };
    await expect(run(client)).rejects.toThrow(/Socket timeout/);
    expect(client.messageDelete).toHaveBeenCalledTimes(2);
  });
});

// ── _markSeenInFolder — chunked mark-all-read ────────────────────────────────
describe('_markSeenInFolder — chunked mark-all-read', () => {
  const run = (client, opts) =>
    ImapManager.prototype._markSeenInFolder.call(ImapManager.prototype, client, 'INBOX', { retryBackoffMs: 0, ...opts });

  it('adds \\Seen to UNSEEN messages in UID-addressed chunks', async () => {
    const uids = Array.from({ length: 1100 }, (_, i) => i + 1);
    const client = {
      search: vi.fn().mockResolvedValue(uids),
      messageFlagsAdd: vi.fn().mockResolvedValue(true),
    };
    const flagged = await run(client, { chunkSize: 500 });

    expect(flagged).toBe(1100);
    // Only unread messages are targeted, and the return is UID-addressed.
    expect(client.search).toHaveBeenCalledWith({ seen: false }, { uid: true });
    expect(client.messageFlagsAdd).toHaveBeenCalledTimes(3); // 500 + 500 + 100
    for (const [range, flags, options] of client.messageFlagsAdd.mock.calls) {
      expect(flags).toEqual(['\\Seen']);
      expect(options).toEqual({ uid: true });
      expect(range.split(',').length).toBeLessThanOrEqual(500);
    }
  });

  it('is a no-op when nothing is unread', async () => {
    const client = {
      search: vi.fn().mockResolvedValue([]),
      messageFlagsAdd: vi.fn(),
    };
    expect(await run(client)).toBe(0);
    expect(client.messageFlagsAdd).not.toHaveBeenCalled();
  });

  it('retries a chunk once, then throws with progress if it keeps failing', async () => {
    const client = {
      search: vi.fn().mockResolvedValue([1, 2, 3]),
      messageFlagsAdd: vi.fn().mockResolvedValue(false),
    };
    await expect(run(client)).rejects.toThrow(/messageFlagsAdd could not be confirmed/);
    expect(client.messageFlagsAdd).toHaveBeenCalledTimes(2);
  });
});

describe('classifyMoveBySearch (#407 empty-uidMap reconciliation)', () => {
  it('treats a non-array search result as "nothing confirmed", never as an empty source', () => {
    // imapflow's search() resolves undefined (no mailbox selected) or false (SEARCH failed)
    // rather than throwing. Reading either as an empty source would mean "every uid left the
    // folder", i.e. the whole batch moved successfully, which is the dangerous conclusion.
    for (const bad of [false, undefined, null]) {
      const r = classifyMoveBySearch([4, 5, 6], bad, 3);
      expect(r.succeeded).toEqual([]);
      expect(r.failed).toEqual([4, 5, 6]);
      expect(r.staleCount).toBeNull();
    }
  });

  it('clean move: all left source, all arrived -> succeeded', () => {
    const r = classifyMoveBySearch([4, 5, 6], /*remaining*/ [], /*destArrived*/ 3);
    expect(r.succeeded).toEqual([4, 5, 6]);
    expect(r.failed).toEqual([]);
    expect(r.staleCount).toBe(0);
  });

  it('stale UID in batch: fewer arrived than left -> ALL failed, no wrong-deletion', () => {
    // 2,3 were stale (moved away earlier), 4,5,6 really moved. All 5 are gone from source,
    // but only 3 arrived in the destination -> conservatively report all failed.
    const r = classifyMoveBySearch([2, 3, 4, 5, 6], /*remaining*/ [], /*destArrived*/ 3);
    expect(r.succeeded).toEqual([]);
    expect(r.failed).toEqual([2, 3, 4, 5, 6]);
    expect(r.staleCount).toBe(2);
  });

  it('partial move failure: some still in source -> those are failed, the rest succeeded', () => {
    // 5,6 still in source (not moved), 4 moved and arrived.
    const r = classifyMoveBySearch([4, 5, 6], /*remaining*/ [5, 6], /*destArrived*/ 1);
    expect(r.succeeded).toEqual([4]);
    expect(r.failed).toEqual([5, 6]);
    expect(r.staleCount).toBe(0);
  });

  it('nothing left the source -> all failed (move did not happen)', () => {
    const r = classifyMoveBySearch([7, 8], /*remaining*/ [7, 8], /*destArrived*/ 0);
    expect(r.succeeded).toEqual([]);
    expect(r.failed).toEqual([7, 8]);
    expect(r.staleCount).toBe(0);
  });

  it('destination not verifiable (null) -> trust source-absence, stale unknown', () => {
    const r = classifyMoveBySearch([4, 5, 6], /*remaining*/ [], /*destArrived*/ null);
    expect(r.succeeded).toEqual([4, 5, 6]);
    expect(r.failed).toEqual([]);
    expect(r.staleCount).toBeNull();
  });

  // What else reaches the destination meanwhile arrives in the same UID range, so the count can
  // make up for a stale UID. The source as a FETCH found it before the move says which one it was.
  it('with the source as it was before the move: a UID that was not there is stale, whatever arrived', () => {
    const r = classifyMoveBySearch([5, 9], /*remaining*/ [], /*destArrived*/ 2, /*presentBefore*/ new Set([5]));
    expect(r.succeeded).toEqual([5]);
    expect(r.failed).toEqual([9]);
    expect(r.staleCount).toBe(1);
  });

  it('with the source as it was before the move: one still there failed, one that left moved', () => {
    const r = classifyMoveBySearch([4, 5, 6], /*remaining*/ [6], /*destArrived*/ null, new Set([4, 5, 6]));
    expect(r.succeeded).toEqual([4, 5]);
    expect(r.failed).toEqual([6]);
    expect(r.staleCount).toBe(0);
  });
});

// pairMovedCopies finds a moved message among the destination's arrivals by its content: the
// Message-ID, sender, subject, Date header and size together. Each case below differs in one part
// only, so it fails when that part is left out of the match.
describe('pairMovedCopies', () => {
  const copy = (uid, { size = 100, ...envelope } = {}) => ({
    uid, size,
    envelope: { messageId: '<a@example.com>', subject: 'Subject', from: [{ address: 'sender@example.com' }], date: new Date('2026-10-01T10:00:00Z'), ...envelope },
  });
  const pairs = (moved, arrivals) => [...pairMovedCopies(moved, arrivals)];

  it.each([
    ['size', { size: 200 }],
    ['Date header', { date: new Date('2026-10-01T10:00:01Z') }],
    ['subject', { subject: 'Re: Subject' }],
    ['sender', { from: [{ address: 'other@example.com' }] }],
    ['Message-ID', { messageId: '<b@example.com>' }],
  ])('tells apart an arrival that differs only in its %s', (_part, other) => {
    expect(pairs([copy(5)], [copy(40, other), copy(41)])).toEqual([[5, 41]]);
  });

  it('pairs a message with no Message-ID by the rest of its content', () => {
    const none = { messageId: undefined };
    expect(pairs([copy(5, none)], [copy(40), copy(41, none)])).toEqual([[5, 41]]);
    expect(pairs([copy(5, { messageId: '<>' })], [copy(40), copy(41, none)])).toEqual([[5, 41]]);
  });

  it('pairs nothing when two arrivals carry the same content', () => {
    expect(pairs([copy(5)], [copy(40), copy(41)])).toEqual([]);
  });

  it('pairs nothing for several identical moved messages, even when only one copy arrived', () => {
    expect(pairs([copy(5), copy(6)], [copy(40)])).toEqual([]);
    expect(pairs([copy(5), copy(6)], [copy(40), copy(41)])).toEqual([]);
  });

  it('pairs each of several different messages with its own arrival, whatever the order', () => {
    expect(pairs([copy(5, { subject: 'A' }), copy(6, { subject: 'B' })], [copy(40, { subject: 'B' }), copy(41), copy(42, { subject: 'A' })]))
      .toEqual([[5, 42], [6, 40]]);
  });
});

// ── sync_error recording — every path that gives up records, every success clears ──────────

// What the UI is told to do about a failure (#674): every recording site goes through
// _recordAccountError, so the code is decided there, next to the text.
describe('_recordAccountError: sync_error_code', () => {
  const ctx = () => ({ _syncErrorState: new Map(), _accountErrorStreak: new Map(), broadcast: vi.fn() });
  const outlook = { id: 'ms-1', user_id: 'u1', email_address: 'maria.lopez@outlook.com', oauth_provider: 'microsoft', oauth_tenant_id: 'consumers' };
  const work = { id: 'ms-2', user_id: 'u1', email_address: 'maria@contoso.example', oauth_provider: 'microsoft', oauth_tenant_id: 'common' };
  const pw = { id: 'pw-1', user_id: 'u1', email_address: 'maria@example.com', oauth_provider: null };
  const written = () => query.mock.calls.find(([sql]) => /SET sync_error = \$1/.test(sql))?.[1];

  beforeEach(() => { query.mockReset(); query.mockResolvedValue({ rows: [] }); });
  afterEach(() => { for (const a of [outlook, work, pw]) clearRefreshFailure(a.id); });

  it.each([
    [outlook, 'User is authenticated but not connected.', 'ms_imap_disabled_personal'],
    [work, 'User is authenticated but not connected.', 'ms_imap_disabled_work'],
    [outlook, 'AUTHENTICATE failed.', 'oauth_reauth'],
    [pw, '[AUTHENTICATIONFAILED] Invalid credentials', 'auth_failed'],
    [pw, 'getaddrinfo ENOTFOUND imap.example.com', 'connection'],
  ])('records %#: %s as %s, in the row and to the client', async (account, detail, code) => {
    const self = ctx();
    await ImapManager.prototype._recordAccountError.call(self, account, detail);
    expect(written()).toEqual([detail, account.id, code]);
    expect(self.broadcast).toHaveBeenCalledWith({ type: 'account_error', accountId: account.id, error: detail, code }, 'u1');
  });

  it('records a refresh that failed for good instead of the AUTHENTICATE failure it caused', async () => {
    const self = ctx();
    noteRefreshFailure(outlook.id, { code: 'oauth_reauth', detail: 'AADSTS700082: The refresh token has expired due to inactivity.' });
    await ImapManager.prototype._recordAccountError.call(self, outlook, 'AUTHENTICATE failed.');
    expect(written()).toEqual(['AADSTS700082: The refresh token has expired due to inactivity.', outlook.id, 'oauth_reauth']);
  });

  it('rewrites the same text when its code changes', async () => {
    const self = ctx();
    const acct = { ...outlook, id: 'ms-dedup' };
    noteFreshToken(acct.id);
    await ImapManager.prototype._recordAccountError.call(self, acct, 'AUTHENTICATE failed.');
    expect(written()).toEqual(['AUTHENTICATE failed.', acct.id, 'connection']);
    // The token is no longer fresh: same text, now "sign in again".
    noteFreshToken(acct.id, Date.now() - 60 * 60 * 1000);
    query.mockClear();
    await ImapManager.prototype._recordAccountError.call(self, acct, 'AUTHENTICATE failed.');
    expect(written()).toEqual(['AUTHENTICATE failed.', acct.id, 'oauth_reauth']);
    // And unchanged, it is not written again.
    query.mockClear();
    await ImapManager.prototype._recordAccountError.call(self, acct, 'AUTHENTICATE failed.');
    expect(written()).toBeUndefined();
  });

  it('clears the code with the text', async () => {
    const self = ctx();
    await ImapManager.prototype._recordAccountError.call(self, outlook, 'User is authenticated but not connected.');
    await ImapManager.prototype._clearAccountError.call(self, outlook);
    expect(query).toHaveBeenLastCalledWith('UPDATE email_accounts SET sync_error = NULL, sync_error_code = NULL WHERE id = $1', [outlook.id]);
    expect(self.broadcast).toHaveBeenLastCalledWith({ type: 'account_connected', accountId: outlook.id }, 'u1');
  });
});

describe('ensureFreshToken: a refresh that cannot succeed is remembered, not swallowed', () => {
  const soon = () => new Date(Date.now() + 60 * 1000).toISOString();
  const account = () => ({ id: 'ms-9', email_address: 'me@outlook.com', oauth_provider: 'microsoft', oauth_token_expiry: soon() });

  beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}); vi.spyOn(console, 'log').mockImplementation(() => {}); });
  afterEach(() => { clearRefreshFailure('ms-9'); vi.restoreAllMocks(); refreshMicrosoftToken.mockReset(); });

  it('notes a terminal failure and goes on with the stored token', async () => {
    const err = Object.assign(new Error('AADSTS70008: The refresh token has expired due to inactivity.'), { accountErrorCode: 'oauth_reauth' });
    refreshMicrosoftToken.mockRejectedValueOnce(err);
    const a = account();
    await expect(ensureFreshToken(a)).resolves.toBe(a);
    expect(refreshFailureFor('ms-9')).toEqual({ code: 'oauth_reauth', detail: err.message });
  });

  it('does not note a failure that may pass by itself', async () => {
    refreshMicrosoftToken.mockRejectedValueOnce(new Error('fetch failed'));
    await ensureFreshToken(account());
    expect(refreshFailureFor('ms-9')).toBeNull();
  });

  it('writes a refreshed token into the account object its caller keeps', async () => {
    const later = new Date(Date.now() + 3600 * 1000).toISOString();
    refreshMicrosoftToken.mockImplementationOnce(async (a) => ({
      ...a, oauth_access_token: 'new', oauth_refresh_token: 'rotated', oauth_token_expiry: later,
    }));
    const held = account();
    await ensureFreshToken(held);
    expect(held).toMatchObject({ oauth_access_token: 'new', oauth_refresh_token: 'rotated', oauth_token_expiry: later });
    await ensureFreshToken(held);
    expect(refreshMicrosoftToken).toHaveBeenCalledOnce();
  });

  it('forgets the failure once a refresh succeeds', async () => {
    noteRefreshFailure('ms-9', { code: 'oauth_reauth', detail: 'old' });
    refreshMicrosoftToken.mockImplementationOnce(async (a) => ({ ...a, oauth_access_token: 'new' }));
    await ensureFreshToken(account());
    expect(refreshFailureFor('ms-9')).toBeNull();
  });
});

describe('forgetAccountError', () => {
  beforeEach(() => { query.mockReset(); query.mockResolvedValue({ rows: [] }); });

  it('clears the row and the cache, so the same failure after a retry is written again', async () => {
    const acct = { id: 'f1', user_id: 'u1', email_address: 'x@example.com' };
    const self = { _syncErrorState: new Map(), _accountErrorStreak: new Map(), _errorForgets: new Map(), broadcast: vi.fn(), forgetAccountError: ImapManager.prototype.forgetAccountError };
    await ImapManager.prototype._recordAccountError.call(self, acct, 'Invalid credentials');
    await self.forgetAccountError('f1');
    expect(query).toHaveBeenLastCalledWith('UPDATE email_accounts SET sync_error = NULL, sync_error_code = NULL WHERE id = $1', ['f1']);
    query.mockClear();
    await ImapManager.prototype._recordAccountError.call(self, acct, 'Invalid credentials');
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('tells open account lists the error is gone', async () => {
    const self = { _syncErrorState: new Map(), _errorForgets: new Map(), broadcast: vi.fn() };
    await ImapManager.prototype.forgetAccountError.call(self, 'f2', 'u1');
    expect(self.broadcast).toHaveBeenCalledWith({ type: 'account_connected', accountId: 'f2' }, 'u1');
  });

  it('a record in flight during the forget does not cache its text, so the next identical failure is written', async () => {
    const acct = { id: 'f3', user_id: 'u1', email_address: 'x@example.com' };
    const self = { _syncErrorState: new Map(), _accountErrorStreak: new Map(), _errorForgets: new Map(), broadcast: vi.fn() };
    let release;
    query.mockImplementationOnce(() => new Promise(r => { release = () => r({ rows: [] }); }));
    const inFlight = ImapManager.prototype._recordAccountError.call(self, acct, 'Invalid credentials');
    await new Promise(r => setTimeout(r, 0));
    // The forget's UPDATE lands, then the in-flight record's write completes.
    await ImapManager.prototype.forgetAccountError.call(self, 'f3', 'u1');
    release();
    await inFlight;
    expect(self._syncErrorState.has('f3')).toBe(false);
    query.mockClear();
    await ImapManager.prototype._recordAccountError.call(self, acct, 'Invalid credentials');
    expect(query).toHaveBeenCalledTimes(1);
  });
});

describe('_recordAccountError / _clearAccountError', () => {
  const acct = { id: 'a1', user_id: 'u1', email_address: 'x@example.com' };

  const mgr = () => {
    const m = new ImapManager(null);
    clearInterval(m._healthCheckTimer);
    clearInterval(m._snippetSchedulerTimer);
    m.broadcast = vi.fn();
    return m;
  };

  beforeEach(() => {
    query.mockReset();
    query.mockResolvedValue({ rows: [] });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => vi.restoreAllMocks());

  it('persists the error and broadcasts it once a recoverable failure repeats', async () => {
    const m = mgr();
    // A connect timeout is recoverable, so the first is deliberately held back: providers that
    // refuse and accept again moments later must not paint the account red. The second, after a
    // backoff has elapsed without success, is a real outage and has to reach the UI.
    await m._recordAccountError(acct, 'IMAP connect timeout (30000ms)');
    expect(query).not.toHaveBeenCalled();
    expect(m.broadcast).not.toHaveBeenCalled();
    await m._recordAccountError(acct, 'IMAP connect timeout (30000ms)');
    expect(query).toHaveBeenCalledWith(
      'UPDATE email_accounts SET sync_error = $1, sync_error_code = $3 WHERE id = $2',
      ['IMAP connect timeout (30000ms)', 'a1', 'connection'],
    );
    expect(m.broadcast).toHaveBeenCalledWith(
      { type: 'account_error', accountId: 'a1', error: 'IMAP connect timeout (30000ms)', code: 'connection' }, 'u1',
    );
  });

  it('does not rewrite an unchanged error — a host down for hours writes once', async () => {
    const m = mgr();
    for (let i = 0; i < 5; i++) await m._recordAccountError(acct, 'read ETIMEDOUT');
    expect(query).toHaveBeenCalledTimes(1);
    expect(m.broadcast).toHaveBeenCalledTimes(1);
  });

  it('writes again when the error text changes', async () => {
    const m = mgr();
    await m._recordAccountError(acct, 'read ETIMEDOUT');
    await m._recordAccountError(acct, 'Reconnect timeout (30000ms)');
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('clears a recorded error and tells the client', async () => {
    const m = mgr();
    await m._recordAccountError(acct, 'read ETIMEDOUT');
    m.broadcast.mockClear();
    await m._clearAccountError(acct);
    expect(query).toHaveBeenLastCalledWith(
      'UPDATE email_accounts SET sync_error = NULL, sync_error_code = NULL WHERE id = $1', ['a1'],
    );
    expect(m.broadcast).toHaveBeenCalledWith({ type: 'account_connected', accountId: 'a1' }, 'u1');
  });

  it('writes through on the first clear after a restart, when the DB may hold a stale error', async () => {
    const m = mgr();
    await m._clearAccountError(acct);
    expect(query).toHaveBeenCalledTimes(1);
    // ...but stays silent: nothing was showing, so there is no transition to announce.
    expect(m.broadcast).not.toHaveBeenCalled();
  });

  it('skips the redundant UPDATE once known-clear — the sync tick must not write every 10s', async () => {
    const m = mgr();
    await m._clearAccountError(acct);
    query.mockClear();
    for (let i = 0; i < 10; i++) await m._clearAccountError(acct);
    expect(query).not.toHaveBeenCalled();
  });

  it('never throws when the DB write fails, and retries the write next time', async () => {
    const m = mgr();
    query.mockRejectedValueOnce(new Error('deadlock detected'));
    await expect(m._recordAccountError(acct, 'read ETIMEDOUT')).resolves.toBeUndefined();
    expect(m.broadcast).not.toHaveBeenCalled();
    query.mockResolvedValue({ rows: [] });
    await m._recordAccountError(acct, 'read ETIMEDOUT');
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('forgets cached state on disconnect so a re-added account writes through', async () => {
    const m = mgr();
    await m._clearAccountError(acct);
    await m.disconnectAccount('a1');
    query.mockClear();
    await m._clearAccountError(acct);
    expect(query).toHaveBeenCalledTimes(1);
  });
});

// ── last_sync is stamped on an empty mailbox too ────────────────────────────────────────────

describe('syncMessages — empty mailbox still stamps last_sync', () => {
  beforeEach(() => { query.mockReset(); query.mockResolvedValue({ rows: [] }); });

  const account = { id: 'acct-empty', user_id: 'user-1', email_address: 'new@example.com', imap_host: 'imap.example.com' };

  it('stamps last_sync when the server reports an empty mailbox', async () => {
    const client = {
      noop: vi.fn(async () => true),
      getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }),
      mailbox: { exists: 0 },
    };
    const result = await ImapManager.prototype.syncMessages.call({}, account, client, 'INBOX', 50, false, true);
    expect(result).toEqual({ insertedCount: 0, broadcastedNewMessages: false });
    const stamps = query.mock.calls.filter(c => /UPDATE email_accounts SET last_sync/.test(c[0]));
    expect(stamps).toHaveLength(1);
    expect(stamps[0][1]).toEqual(['acct-empty']);
  });

  it('invalidates a previous UID epoch even when the rebuilt mailbox is empty', async () => {
    query.mockImplementation(async sql => ({ rows: sql.includes('SELECT uid_validity') ? [{ uid_validity: '7' }] : [], rowCount: 0 }));
    const mgr = { _bgConnSem: createKeyedSemaphore(2), backfillMessages: vi.fn().mockResolvedValue() };
    const client = { noop: async () => true, getMailboxLock: async () => ({ release() {} }), mailbox: { exists: 0, uidValidity: 8n } };
    await ImapManager.prototype.syncMessages.call(mgr, account, client, 'INBOX', 50, false, true);
    await new Promise(resolve => setImmediate(resolve));
    const purge = query.mock.calls.findIndex(([sql]) => sql.startsWith('DELETE FROM messages'));
    const stamp = query.mock.calls.findIndex(([sql]) => sql.includes('uid_validity=COALESCE'));
    expect(purge).toBeGreaterThanOrEqual(0);
    expect(stamp).toBeGreaterThan(purge);
    expect(query.mock.calls[stamp][1]).toEqual([account.id, 'INBOX', 8]);
  });

  it('still releases the mailbox lock on the empty path', async () => {
    const release = vi.fn();
    const client = { noop: async () => true, getMailboxLock: vi.fn().mockResolvedValue({ release }), mailbox: { exists: 0 } };
    await ImapManager.prototype.syncMessages.call({}, account, client, 'INBOX', 50, false, true);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('does NOT stamp when the mailbox object is missing — unknown state, not a confirmed sync', async () => {
    const client = { noop: async () => true, getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }), mailbox: null };
    await expect(
      ImapManager.prototype.syncMessages.call({}, account, client, 'INBOX', 50, false, true)
    ).resolves.toEqual({ insertedCount: 0, broadcastedNewMessages: false });
    expect(query.mock.calls.filter(c => /UPDATE email_accounts SET last_sync/.test(c[0]))).toHaveLength(0);
  });
});

// ── Frozen mailbox view on a long-lived session ──────────────────────────────────────────
//
// Yahoo only catches a session's view of its selected mailbox up when the client sends a
// command that lets it: a session holding INBOX kept its SELECT-time counts through new mail,
// and a UID STORE naming a message delivered since answered OK and changed nothing. The
// persistent connection is such a session, so a sync that re-uses its selected mailbox
// must NOOP before trusting the view.
describe('syncMessages refreshes a selected mailbox it did not re-select', () => {
  const account = { id: 'acct-frozen', user_id: 'u1', imap_host: 'imap.mail.yahoo.com' };
  beforeEach(() => {
    query.mockReset();
    query.mockResolvedValue({ rows: [], rowCount: 0 });
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('acts on the view the NOOP delivered, not the frozen one', async () => {
    // Frozen view: 3 messages. The NOOP reports the mailbox is now empty, so the sync must
    // take the empty path. Skipping the NOOP would sync against the stale count.
    const mailbox = { exists: 3, uidValidity: 8n };
    const client = {
      mailbox,
      noop: vi.fn(async () => { mailbox.exists = 0; return true; }),
      getMailboxLock: vi.fn(async () => ({ release() {} })),
    };
    await ImapManager.prototype.syncMessages.call({}, account, client, 'INBOX', 50, false, true);
    expect(client.noop).toHaveBeenCalledTimes(1);
    expect(query.mock.calls.some(([sql]) => sql.includes('total_count=0'))).toBe(true);
  });

  it('sends no NOOP when the lock ran a fresh SELECT', async () => {
    const client = {
      mailbox: { exists: 5 },
      noop: vi.fn(async () => true),
      getMailboxLock: vi.fn(async () => { client.mailbox = { exists: 0 }; return { release() {} }; }),
    };
    await ImapManager.prototype.syncMessages.call({}, account, client, 'INBOX', 50, false, true);
    expect(client.noop).not.toHaveBeenCalled();
  });

  it('sends no NOOP when nothing was selected before the lock', async () => {
    const client = {
      mailbox: false,
      noop: vi.fn(async () => true),
      getMailboxLock: vi.fn(async () => { client.mailbox = { exists: 0 }; return { release() {} }; }),
    };
    await ImapManager.prototype.syncMessages.call({}, account, client, 'INBOX', 50, false, true);
    expect(client.noop).not.toHaveBeenCalled();
  });

  it('a failed refresh aborts the sync, releases the lock, and writes nothing', async () => {
    const release = vi.fn();
    const client = {
      mailbox: { exists: 0 },
      noop: vi.fn(async () => false),   // imapflow reports a failed NOOP as false, not a throw
      getMailboxLock: vi.fn(async () => ({ release })),
    };
    await expect(
      ImapManager.prototype.syncMessages.call({}, account, client, 'INBOX', 50, false, true)
    ).rejects.toThrow(/NOOP/);
    expect(release).toHaveBeenCalledTimes(1);
    expect(query).not.toHaveBeenCalled();
  });
});

describe('hung IMAP transport recovery', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    query.mockReset();
    // The tick re-reads the account it holds: a live, enabled one here.
    query.mockImplementation(async (sql) => (sql.startsWith('SELECT * FROM email_accounts')
      ? { rows: [{ ...acct, enabled: true }] } : { rows: [] }));
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  const acct = { id: 'recovery', user_id: 'u1', imap_host: 'imap.example.com' };
  function setup() {
    const mgr = new ImapManager(null);
    for (const key of ['_healthCheckTimer', '_snippetSchedulerTimer', '_stalenessCheckTimer', '_flagPushReconcilerTimer']) clearInterval(mgr[key]);
    const client = { close: vi.fn(), logout: vi.fn(() => new Promise(() => {})) };
    mgr.connections.set(acct.id, client);
    return { mgr, client };
  }
  it('force-closes a timed-out sync and releases its guard', async () => {
    const { mgr, client } = setup();
    mgr.syncMessages = vi.fn(() => new Promise(() => {}));
    const tick = mgr._syncTick(acct);
    await vi.advanceTimersByTimeAsync(55000);
    await tick;
    expect(client.close).toHaveBeenCalledOnce();
    expect(client.logout).not.toHaveBeenCalled();
    expect(mgr.connections.has(acct.id)).toBe(false);
    expect(mgr.syncingAccounts.has(acct.id)).toBe(false);
  });
  it('does not close a replacement connection when an older sync times out', async () => {
    const { mgr, client } = setup();
    mgr.syncMessages = vi.fn(() => new Promise(() => {}));
    const tick = mgr._syncTick(acct);
    const successor = { close: vi.fn() };
    mgr.connections.set(acct.id, successor);
    await vi.advanceTimersByTimeAsync(55000);
    await tick;
    expect(successor.close).not.toHaveBeenCalled();
    expect(mgr.connections.get(acct.id)).toBe(successor);
    expect(client.logout).not.toHaveBeenCalled();
  });
  it('applies a settings change made while connected on the next tick', async () => {
    const { mgr } = setup();
    const held = { ...acct, antispam_enabled: false };
    query.mockImplementation(async (sql) => (sql.startsWith('SELECT * FROM email_accounts')
      ? { rows: [{ ...acct, enabled: true, antispam_enabled: true }] } : { rows: [] }));
    mgr.syncMessages = vi.fn(async (account) => { expect(account.antispam_enabled).toBe(true); return {}; });
    await mgr._syncTick(held);
    expect(mgr.syncMessages).toHaveBeenCalledOnce();
    expect(held.antispam_enabled).toBe(true);
  });
  it('disconnects an account removed or disabled while connected, instead of syncing it', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    for (const rows of [[], [{ ...acct, enabled: false }]]) {
      const { mgr, client } = setup();
      query.mockImplementation(async () => ({ rows }));
      mgr.syncIntervals.set(acct.id, setInterval(() => {}, 60000));
      mgr.syncMessages = vi.fn();
      await mgr._syncTick(acct);
      expect(mgr.syncMessages).not.toHaveBeenCalled();
      expect(client.close).toHaveBeenCalledOnce();
      expect(mgr.connections.has(acct.id)).toBe(false);
      expect(mgr.syncIntervals.has(acct.id)).toBe(false);
    }
  });
  it('disconnect completes even when graceful logout would never settle', async () => {
    const { mgr, client } = setup();
    await mgr.disconnectAccount(acct.id);
    expect(client.close).toHaveBeenCalledOnce();
    expect(client.logout).not.toHaveBeenCalled();
    expect(mgr.connections.has(acct.id)).toBe(false);
  });
});

describe('staleness probe connection recovery', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    getConnectionPolicy.mockResolvedValue({ allowPrivateHosts: true });
    resolveForConnection.mockResolvedValue({ host: '::1', addresses: ['::1', '127.0.0.1'] });
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  it('retries a stalled dual-stack login over IPv4 and closes both probe transports', async () => {
    const interval = vi.spyOn(globalThis, 'setInterval');
    const mgr = new ImapManager(null);
    const probeCycle = interval.mock.calls.find(([, ms]) => ms === 180000)[0];
    vi.clearAllTimers();
    const acct = { id: 'probe-recovery', user_id: 'u1', imap_host: 'imap.example.com', imap_tls: true };
    const persistent = { close: vi.fn() };
    mgr.connections.set(acct.id, persistent);
    query.mockImplementation(async sql => ({ rows: sql.includes('MAX(uid)') ? [{ maxuid: 100 }] : [acct] }));
    const clients = [];
    ImapFlow.mockImplementation(function () {
      const client = Object.assign(new EventEmitter(), {
        connect: vi.fn(() => clients.length === 1 ? new Promise(() => {}) : Promise.resolve()),
        close: vi.fn(),
        noop: vi.fn(async () => true),
        getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }),
        search: vi.fn().mockResolvedValue([]),
      });
      clients.push(client);
      return client;
    });
    const cycle = probeCycle();
    await vi.advanceTimersByTimeAsync(25000);
    await cycle;
    expect(clients).toHaveLength(2);
    expect(ImapFlow.mock.calls.at(-1)[0].host).toBe('127.0.0.1');
    expect(clients[0].close).toHaveBeenCalledOnce();
    expect(clients[1].search).toHaveBeenCalledWith({ uid: '101:*' }, { uid: true });
    expect(clients[1].close).toHaveBeenCalledOnce();
    expect(persistent.close).not.toHaveBeenCalled();
    expect(mgr._stalenessCheckRunning).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('Gmail label memberships (#418)', () => {
  let rows, acct, serverUids;
  const sent = '[Gmail]/Sent Mail';
  const parsed = uid => ({ uid, messageId: '<self@example.com>', subject: 'Self mail',
    fromEmail: 'me@example.com', to: [], cc: [], replyTo: [], date: new Date('2026-09-01'),
    isRead: true, flags: ['\\Seen'], parsedHeaders: {} });
  function clientFor(folder) {
    return Object.assign(new EventEmitter(), {
      mailbox: { exists: serverUids.length, uidValidity: 1 },
      connect: vi.fn().mockResolvedValue(), close: vi.fn(), logout: vi.fn().mockResolvedValue(),
      noop: vi.fn(async () => true),
      getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }),
      search: vi.fn(async () => serverUids),
      fetch: vi.fn(async function* (range) {
        const uids = range.includes(':') ? serverUids : range.split(',').map(Number);
        // flags ride along like a real server's FETCH response: the #495 split reads
        // msg.flags directly on its cheap uid+flags pass over cached rows.
        for (const uid of uids) yield { uid, folder, flags: new Set(['\\Seen']) };
      }),
    });
  }
  beforeEach(() => {
    vi.useFakeTimers();
    rows = []; serverUids = [1];
    acct = { id: 'gmail-418', user_id: 'u418', enabled: true, imap_host: 'imap.gmail.com', imap_tls: true };
    parseMessage.mockImplementation(async m => parsed(m.uid));
    getConnectionPolicy.mockResolvedValue({ allowPrivateHosts: true });
    resolveForConnection.mockResolvedValue({ host: '127.0.0.1', addresses: ['127.0.0.1'] });
    query.mockReset();
    query.mockImplementation(async (sql, params = []) => {
      const local = rows.filter(r => r.folder === params[1]);
      if (sql.includes('SELECT * FROM email_accounts') || sql.includes('SELECT id FROM email_accounts')) return { rows: [acct] };
      if (sql.includes('SELECT uid_validity, total_count')) return { rows: [{ uid_validity: 1, total_count: local.length }] };
      if (sql.includes('SELECT uid_validity')) return { rows: [{ uid_validity: 1 }] };
      if (sql.includes('COUNT(*) as count')) return { rows: [{ count: local.length, max_uid: Math.max(0, ...local.map(r => r.uid)) }] };
      if (sql.includes('COALESCE(MAX(uid), 0)')) return { rows: [{ max_uid: Math.max(0, ...local.map(r => r.uid)) }] };
      if (sql.trim().startsWith('SELECT') && sql.includes('COUNT(*)')) return { rows: [{ n: local.length }] };
      if (sql.includes('SELECT uid FROM messages')) return { rows: local.map(r => ({ uid: r.uid })) };
      if (sql.includes('AND 1 = (SELECT COUNT')) {
        // Model the existing single-row relocation: whichever folder syncs last wins.
        const same = rows.filter(r => r.messageId === params[3]);
        if (same.length === 1 && (same[0].folder !== params[0] || same[0].uid !== params[1])) {
          Object.assign(same[0], { folder: params[0], uid: params[1] });
          return { rows: [{ id: 'relocated' }] };
        }
        return { rows: [] };
      }
      if (sql.includes('INSERT INTO messages')) {
        const exists = rows.some(r => r.folder === params[2] && r.uid === params[1]);
        if (!exists) rows.push({ folder: params[2], uid: params[1], messageId: params[3] });
        return { rows: [{ id: `row-${rows.length}`, is_new: !exists }] };
      }
      return { rows: [] };
    });
  });
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); });
  const manager = () => ({ backfillRunning: new Set(), broadcast: vi.fn(), pluginFacade: {}, _secondaryConnectBlocked: () => null, _noteSecondaryRefusal: vi.fn(),
    maybeClassifyNewMessage: vi.fn(),
    // A re-sync of cached rows now routes flags through the bulk path (#495) instead of
    // re-upserting each row, so the bare-object manager needs the real method.
    _applyFlagUpdates: ImapManager.prototype._applyFlagUpdates });
  async function sync(mgr, folder) {
    await ImapManager.prototype.syncMessages.call(mgr, acct, clientFor(folder), folder, 20, false, true);
  }
  async function backfill(mgr, folder) {
    ImapFlow.mockImplementation(function () { return clientFor(folder); });
    const pending = ImapManager.prototype.backfillMessages.call(mgr, acct, folder);
    await vi.runAllTimersAsync();
    await pending;
  }
  for (const mode of ['sync', 'backfill']) {
    for (const order of [['INBOX', sent], [sent, 'INBOX'], ['INBOX', 'Projects']]) {
      it(`${mode} preserves both memberships in order ${order.join(' -> ')}`, async () => {
        const mgr = manager();
        const run = mode === 'sync' ? sync : backfill;
        for (const folder of order) await run(mgr, folder);
        expect(rows.map(r => r.folder).sort()).toEqual([...order].sort());
        for (const folder of order) await run(mgr, folder);
        expect(rows).toHaveLength(2);
      });
    }
  }
  for (const mode of ['sync', 'backfill']) {
    for (const [host, expected] of [['imap.gmail.com', '9007199254740993'], ['imap.example.test', null]]) {
      it(`${mode} scopes provider identity to Gmail on ${host}`, async () => {
        acct.imap_host = host;
        parseMessage.mockImplementation(async m => ({ ...parsed(m.uid), providerMsgid: '9007199254740993' }));
        await (mode === 'sync' ? sync : backfill)(manager(), 'INBOX');
        const [sql, values] = query.mock.calls.find(([sql]) => sql.includes('INSERT INTO messages'));
        const columns = sql.match(/INSERT INTO messages\s*\(([^)]*)\)/)[1].split(',').map(c => c.trim());
        expect(columns).toContain('provider_msgid');
        expect(values[columns.indexOf('provider_msgid')]).toBe(expected);
      });
    }
  }
  // A FETCH that names one message the server cannot produce fails as a whole (Gmail's "Some
  // messages could not be FETCHed"). Backfill used to retry it forever at a batch of 10.
  it('isolates a message the server refuses to hand over, skips it, and backfills the rest', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    serverUids = Array.from({ length: 30 }, (_, k) => k + 1);
    ImapFlow.mockImplementation(function () {
      const client = clientFor('INBOX');
      const fetchAll = client.fetch;
      client.fetch = vi.fn(function (range, ...rest) {
        if (!range.includes(':') && range.split(',').map(Number).includes(17)) {
          return (async function* () {
            if (range) throw new Error('Some messages could not be FETCHed (Failure)');
            yield null;
          })();
        }
        return fetchAll(range, ...rest);
      });
      return client;
    });
    const pending = ImapManager.prototype.backfillMessages.call(manager(), acct, 'INBOX');
    await vi.runAllTimersAsync();
    await pending;
    expect(rows.filter(r => r.folder === 'INBOX').map(r => r.uid).sort((a, b) => a - b))
      .toEqual(serverUids.filter(uid => uid !== 17));
    const written = query.mock.calls.filter(([sql]) => sql.includes('INSERT INTO unfetchable_uids'));
    expect(written.some(([, params]) => params[2].map(Number).includes(17))).toBe(true);
  });
  // #920 review: the run that writes a refused message off logged it twice, once from
  // noteUnfetchable ("giving up on UID") and once as the skip. One message, one line.
  for (const [attempts, writtenOff] of [[3, true], [1, false]]) {
    it(`logs one line for a refused message${writtenOff ? ' that this run writes off' : ' still below the write-off'}`, async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.spyOn(console, 'error').mockImplementation(() => {});
      serverUids = Array.from({ length: 30 }, (_, k) => k + 1);
      const base = query.getMockImplementation();
      query.mockImplementation(async (sql, params) => (sql.includes('INSERT INTO unfetchable_uids')
        ? { rows: params[2].map(uid => ({ uid, attempts })) } : base(sql, params)));
      ImapFlow.mockImplementation(function () {
        const client = clientFor('INBOX');
        const fetchAll = client.fetch;
        client.fetch = vi.fn(function (range, ...rest) {
          if (!range.includes(':') && range.split(',').map(Number).includes(17)) {
            return (async function* () {
              if (range) throw new Error('Some messages could not be FETCHed (Failure)');
              yield null;
            })();
          }
          return fetchAll(range, ...rest);
        });
        return client;
      });
      const pending = ImapManager.prototype.backfillMessages.call(manager(), acct, 'INBOX');
      await vi.runAllTimersAsync();
      await pending;
      const about17 = warn.mock.calls.map(c => String(c[0])).filter(m => /UID 17\b/.test(m));
      expect(about17).toHaveLength(1);
      expect(about17[0]).toMatch(/^Backfill skipping UID 17 in .*: the server refused it 3 times \(Some messages could not be FETCHed/);
      if (writtenOff) expect(about17[0]).toMatch(/; giving up on it after 3 attempts, not counted as missing for the next 7 days$/);
      else expect(about17[0]).not.toMatch(/giving up/);
    });
  }
  // Throttling or a dropped connection says nothing about the message a FETCH named: it must not
  // count toward writing that message off, and a run that cannot get through ends instead.
  // Dovecot's default for a corrupt message (imap_fetch_failure disconnect-immediately) drops the
  // connection instead of answering NO. Every retry logs in again first, so a FETCH of one UID that
  // keeps dropping a working connection is that message: it counts toward the write-off.
  it('writes off a message whose FETCH drops the connection every time, and backfills the rest', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    serverUids = Array.from({ length: 30 }, (_, k) => k + 1);
    ImapFlow.mockImplementation(function () {
      const client = clientFor('INBOX');
      const fetchAll = client.fetch;
      client.fetch = vi.fn(function (range, ...rest) {
        if (!range.includes(':') && range.split(',').map(Number).includes(17)) {
          return (async function* () {
            if (range) throw new Error('Connection not available');
            yield null;
          })();
        }
        return fetchAll(range, ...rest);
      });
      return client;
    });
    const pending = ImapManager.prototype.backfillMessages.call(manager(), acct, 'INBOX');
    await vi.runAllTimersAsync();
    await pending;
    const written = query.mock.calls.filter(([sql]) => sql.includes('INSERT INTO unfetchable_uids'));
    expect(written.some(([, params]) => params[2].map(Number).includes(17))).toBe(true);
    expect(rows.filter(r => r.folder === 'INBOX').map(r => r.uid).sort((a, b) => a - b))
      .toEqual(serverUids.filter(uid => uid !== 17));
  });

  it('writes nothing off when the failures are throttling, and ends the run', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    serverUids = Array.from({ length: 30 }, (_, k) => k + 1);
    ImapFlow.mockImplementation(function () {
      const client = clientFor('INBOX');
      const fetchAll = client.fetch;
      client.fetch = vi.fn(function (range, ...rest) {
        if (!range.includes(':') && range.split(',').map(Number).includes(17)) {
          return (async function* () {
            if (range) throw new Error('NO [THROTTLED] Account exceeded command or bandwidth limits');
            yield null;
          })();
        }
        return fetchAll(range, ...rest);
      });
      return client;
    });
    const pending = ImapManager.prototype.backfillMessages.call(manager(), acct, 'INBOX');
    await vi.runAllTimersAsync();
    await pending;
    expect(query.mock.calls.some(([sql]) => sql.includes('INSERT INTO unfetchable_uids'))).toBe(false);
    // Newest first: 30 down to 18 came in, and the run ended at 17 instead of writing it off.
    expect(rows.filter(r => r.folder === 'INBOX').map(r => r.uid).sort((a, b) => a - b))
      .toEqual(Array.from({ length: 13 }, (_, k) => k + 18));
  });

  it('grows the batch back after a failure streak passes', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    serverUids = Array.from({ length: 600 }, (_, k) => k + 1);
    let failures = 3;
    const sizes = [];
    ImapFlow.mockImplementation(function () {
      const client = clientFor('INBOX');
      const fetchAll = client.fetch;
      client.fetch = vi.fn(function (range, ...rest) {
        if (!range.includes(':')) {
          sizes.push(range.split(',').length);
          if (failures-- > 0) {
            return (async function* () { if (range) throw new Error('Connection not available'); yield null; })();
          }
        }
        return fetchAll(range, ...rest);
      });
      return client;
    });
    const pending = ImapManager.prototype.backfillMessages.call(manager(), acct, 'INBOX');
    await vi.runAllTimersAsync();
    await pending;
    // Three failures at 500, halved to 250, which passes; back to 500, which takes the other 350.
    expect(sizes).toEqual([500, 500, 500, 250, 350]);
  });

  it('repairs an older INBOX hole even when cached counts and maximum UID look complete', async () => {
    serverUids = [1, 2];
    rows = [{ folder: 'INBOX', uid: 2 }, { folder: 'INBOX', uid: 3 },
      { folder: sent, uid: 10, messageId: '<self@example.com>' }];
    await backfill(manager(), 'INBOX');
    expect(rows).toContainEqual(expect.objectContaining({ folder: 'INBOX', uid: 1 }));
    expect(rows).toContainEqual(expect.objectContaining({ folder: sent, uid: 10 }));
  });
  for (const host of ['imap.example.com', 'imap.purelymail.com', 'imap.mail.me.com']) {
    for (const mode of ['sync', 'backfill']) {
      it(`${mode} preserves shared Message-IDs across folders on ${host}`, async () => {
        acct.imap_host = host;
        const mgr = manager();
        const run = mode === 'sync' ? sync : backfill;
        await run(mgr, 'INBOX');
        await run(mgr, 'Sent');
        expect(rows.map(r => r.folder).sort()).toEqual(['INBOX','Sent']);
        await run(mgr,'INBOX');
        expect(rows).toHaveLength(2);
      });
      it(`${mode} preserves two live UIDs with the same Message-ID inside one folder on ${host}`, async () => {
        acct.imap_host = host;
        serverUids = [1,2];
        const mgr = manager();
        const run = mode === 'sync' ? sync : backfill;
        await run(mgr, 'INBOX');
        expect(rows.map(r => r.uid).sort()).toEqual([1,2]);
        await run(mgr, 'INBOX');
        expect(rows).toHaveLength(2);
      });
    }
  }
});

describe('Gmail staleness membership check (#418)', () => {
  beforeEach(() => query.mockReset());
  it('does not let a Sent copy mask a missing INBOX UID', async () => {
    query.mockResolvedValue({ rows: [] });
    const account = { id: 'a418', imap_host: 'imap.gmail.com' };
    expect(await countMissingInboxCopies(account, [{ uid: 7, messageId: 'self@example.com' }])).toBe(1);
    expect(query).toHaveBeenCalledWith(expect.stringContaining("folder = 'INBOX'"), ['a418', [7]]);
  });
  it('compares exact INBOX UIDs and handles pg bigint strings', async () => {
    query.mockResolvedValue({ rows: [{ uid: '7' }] });
    expect(await countMissingInboxCopies({ id: 'a418', imap_host: 'imap.gmail.com' }, [
      { uid: 7, messageId: 'same' }, { uid: 8, messageId: 'same' },
    ])).toBe(1);
  });
  it('uses exact UID membership on non-Gmail providers too', async () => {
    query.mockResolvedValue({ rows: [{ uid: '7' }] });
    expect(await countMissingInboxCopies({ id: 'a418', imap_host: 'imap.example.com' }, [
      { uid: 7, messageId: 'same' }, { uid: 8, messageId: null },
    ])).toBe(1);
  });
  it('does not count phantom search results that FETCH did not return', async () => {
    expect(await countMissingInboxCopies({ imap_host: 'imap.gmail.com' }, [])).toBe(0);
    expect(query).not.toHaveBeenCalled();
  });
});

describe('folder integrity reconciliation safety', () => {
  const acct = { id: 'count-test', user_id: 'u', imap_host: 'imap.example.com' };
  const observed = { uidValidity: 8n, uidNext: 20, highestModseq: 22n };
  beforeEach(() => { query.mockReset(); query.mockResolvedValue({ rows: [], rowCount: 0 }); });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });
  function setup(uids, exists = uids.length) {
    const lock = { release: vi.fn() };
    const client = { mailbox: { exists, uidValidity: 8n }, noop: async () => true, getMailboxLock: async () => lock, search: async () => uids,
      fetch: async function* () { for (const uid of uids) yield { uid, flags: new Set() }; } };
    const mgr = Object.assign(Object.create(ImapManager.prototype), {
      _withCountClient: async (_a, fn) => fn(client), syncMessages: vi.fn().mockResolvedValue({}),
      _applyFlagUpdates: vi.fn().mockResolvedValue(0), _isMoveUidGuarded: () => false,
      broadcast: vi.fn(), backfillMessages: vi.fn(), _bgConnSem: createKeyedSemaphore(2),
    });
    return { mgr, client, lock };
  }
  it('never deletes or checkpoints after a truncated flag fetch', async () => {
    const { mgr, lock } = setup([1], 2);
    await expect(mgr._refreshObservedFolder(acct, 'Sent', observed)).rejects.toThrow('Incomplete');
    expect(query.mock.calls.some(([sql]) => /DELETE|status_synced_at/.test(sql))).toBe(false);
    expect(lock.release).toHaveBeenCalledOnce();
  });
  it('rejects failed FETCH instead of treating the collected prefix as complete', async () => {
    const { mgr, client } = setup([1], 2);
    client.fetch = async function* () { yield { uid: 1, flags: new Set() }; throw new Error('Disconnected'); };
    await expect(mgr._refreshObservedFolder(acct, 'Sent', observed)).rejects.toThrow('Disconnected');
    expect(query).not.toHaveBeenCalled();
  });
  it.each([false, [2]])('does not delete on unavailable or equal-count changed membership (%s)', async response => {
    const { mgr, client } = setup([1]);
    client.search = async () => response;
    await expect(mgr._refreshObservedFolder(acct, 'Sent', observed)).rejects.toThrow();
    expect(query).not.toHaveBeenCalled();
  });

  it('a missing old UID schedules backfill without claiming a completed sync', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { mgr } = setup([1, 2]);
    query.mockResolvedValue({ rows: [{ uid: '2' }] });
    await mgr._refreshObservedFolder(acct, 'Sent', observed);
    expect(mgr.backfillMessages).toHaveBeenCalledWith(acct, 'Sent');
    expect(query.mock.calls.some(([sql]) => sql.includes('status_synced_at'))).toBe(false);
    expect(mgr._bgConnSem.activeCount(acct.imap_host)).toBe(0);
  });
  it('checkpoints only after fully verified membership', async () => {
    const { mgr } = setup([1, 2]);
    query.mockResolvedValue({ rows: [{ uid: '1' }, { uid: '2' }] });
    await mgr._refreshObservedFolder(acct, 'Sent', observed);
    const checkpoint = query.mock.calls.find(([sql]) => sql.includes('status_synced_at'));
    expect(checkpoint[1]).toEqual([acct.id, 'Sent', 20, '8', '22']);
    expect(checkpoint[0]).toContain('uid_validity=$4');
  });
  it('a rebuilt mailbox cannot use the previous epoch observation as a checkpoint', async () => {
    const { mgr, client } = setup([1]);
    client.mailbox.uidValidity = 9n;
    await mgr._refreshObservedFolder(acct, 'Sent', observed);
    expect(query).not.toHaveBeenCalled();
  });
  it('only removes old unguarded cached rows from a verified empty folder and checks the UID epoch in SQL', async () => {
    const { mgr } = setup([]);
    const order = [];
    mgr._isMoveUidGuarded = (_a, _f, uid) => uid === 2;
    query.mockImplementation(async sql => {
      if (sql.startsWith('SELECT uid,')) return { rows: [
        { uid: '1', synced_at: new Date(0) }, { uid: '2', synced_at: new Date(0) },
        { uid: '3', synced_at: new Date(Date.now() + 60000) },
      ] };
      if (sql.startsWith('DELETE')) return { rows: [{ thread_key: 'actual' }], rowCount: 1 };
      if (sql.includes('UPDATE folders f')) order.push('recount');
      return { rows: [], rowCount: 0 };
    });
    const hook = vi.spyOn(pluginRegistry, 'runHook').mockImplementation(async name => {
      if (name === 'messageRowsDeleted') order.push('hook');
      return [];
    });
    await mgr._refreshObservedFolder(acct, 'Sent', observed);
    const deletion = query.mock.calls.find(([sql]) => sql.startsWith('DELETE'));
    expect(deletion[1][2]).toEqual([1]);
    expect(deletion[0]).toContain('uid_validity=$5');
    expect(deletion[0]).toContain('RETURNING thread_key');
    expect(hook).toHaveBeenCalledWith('messageRowsDeleted', { account: acct, folder: 'Sent', threadKeys: ['actual'] });
    expect(order).toEqual(['recount', 'hook']);
  });

  it('backs off unresolved membership without blocking other folders or advancing a checkpoint', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { mgr } = setup([]);
    Object.assign(mgr, { _statusSyncBackoff: new Map(), _statusSyncRunning: new Set(), backfillRunning: new Set(), onDemandSyncing: new Map(), _secondaryConnectBlocked: () => null, _noteSecondaryRefusal: vi.fn(),
      _refreshObservedFolder: vi.fn().mockResolvedValue(false) });
    expect(mgr._queueObservedFolder(acct, 'INBOX', observed)).toBe(true);
    await new Promise(resolve => setImmediate(resolve));
    expect(mgr._queueObservedFolder(acct, 'INBOX', observed)).toBe(false);
    expect(mgr._queueObservedFolder(acct, 'Sent', observed)).toBe(true);
    await new Promise(resolve => setImmediate(resolve));
    expect(query.mock.calls.some(([sql]) => sql.includes('status_synced_at'))).toBe(false);
    const key = `${acct.id}:INBOX`;
    for (let i = 0; i < 10; i++) mgr._noteIntegrityRetry(key);
    expect(mgr._statusSyncBackoff.get(key).until-Date.now()).toBe(15*60000);
  });

  it('connection admission timeout removes its waiter without consuming a later released slot', async () => {
    vi.useFakeTimers();
    const sem = createKeyedSemaphore(1);
    await sem.acquire('host');
    const failed = expect(sem.acquire('host', { timeoutMs: 10 })).rejects.toThrow('admission timed out');
    await vi.advanceTimersByTimeAsync(10);
    await failed;
    expect(sem.waitingCount('host')).toBe(0);
    sem.release('host');
    expect(sem.activeCount('host')).toBe(0);
    await sem.acquire('host');
    expect(sem.activeCount('host')).toBe(1);
    sem.release('host');
  });
});

describe('backfill optional metadata fallback', () => {
  const query = { uid: true, flags: true, envelope: true, bodyStructure: true, headers: true };
  const collect = async iterator => { const out=[]; for await (const item of iterator) out.push(item.uid); return out; };
  it('retries only omitted UIDs after the full metadata fetch is drained', async () => {
    let drained=false;
    const client = { fetch: vi.fn((range) => (async function* () {
      if (range==='1,2,3') { yield {uid:1}; drained=true; }
      else { expect(drained).toBe(true); yield {uid:2}; yield {uid:3}; }
    })()) };
    expect(await collect(fetchBackfillBatch(client,[1,2,3],query))).toEqual([1,2,3]);
    expect(client.fetch.mock.calls[1]).toEqual(['2,3',{uid:true,flags:true,envelope:true},{uid:true}]);
  });
  it('does not add another request for a complete metadata response', async () => {
    const client = { fetch: vi.fn(async function* () { yield {uid:1}; }) };
    expect(await collect(fetchBackfillBatch(client,[1],query))).toEqual([1]);
    expect(client.fetch).toHaveBeenCalledTimes(1);
  });
  it('never invents rows for unfetchable UIDs or accepts unrequested/duplicate responses', async () => {
    const client = { fetch: vi.fn(async function* () { yield {uid:1}; yield {uid:1}; yield {uid:99}; }) };
    expect(await collect(fetchBackfillBatch(client,[1,2],query))).toEqual([1]);
    expect(client.fetch).toHaveBeenCalledTimes(3);
    // The last request reads only the header block, with BODY.PEEK (imapflow's headers: true).
    expect(client.fetch.mock.calls[2]).toEqual(['2',{uid:true,flags:true,internalDate:true,size:true,headers:true},{uid:true}]);
  });
  it('propagates transport failure rather than declaring a partial batch complete', async () => {
    const client = { fetch: vi.fn(async function* () { yield {uid:1}; throw new Error('Disconnected'); }) };
    await expect(collect(fetchBackfillBatch(client,[1,2],query))).rejects.toThrow('Disconnected');
    expect(client.fetch).toHaveBeenCalledTimes(1);
  });
});

// ── v0.2 antispam ingest hook (shared by syncMessages and backfillMessages) ──

describe('maybeClassifyNewMessage — antispam ingest hook', () => {
  beforeEach(() => { classifyAndTagMessage.mockReset(); });

  it('does nothing for accounts with antispam disabled', () => {
    const mgr = new ImapManager(null);
    mgr.maybeClassifyNewMessage({ id: 'acct', antispam_enabled: false }, 'msg-1', { parsedHeaders: {} });
    expect(classifyAndTagMessage).not.toHaveBeenCalled();
  });

  it('hands the new message to the pipeline with headers and the imap facade', () => {
    const mgr = new ImapManager(null);
    classifyAndTagMessage.mockResolvedValue({ verdict: 'spam' });
    mgr.maybeClassifyNewMessage(
      { id: 'acct', antispam_enabled: true }, 'msg-1',
      { parsedHeaders: { 'authentication-results': 'mx.example.com; dkim=fail' } },
    );
    expect(classifyAndTagMessage).toHaveBeenCalledTimes(1);
    const [messageId, opts] = classifyAndTagMessage.mock.calls[0];
    expect(messageId).toBe('msg-1');
    expect(opts.headers).toEqual({ 'authentication-results': 'mx.example.com; dkim=fail' });
    expect(typeof opts.imap.moveMessage).toBe('function');
    expect(typeof opts.imap.broadcast).toBe('function');
    expect(typeof opts.imap._guardMoveUid).toBe('function');
    expect(typeof opts.imap._unguardMoveUid).toBe('function');
  });

  it('defaults to an empty header list when the parsed message has none', () => {
    const mgr = new ImapManager(null);
    classifyAndTagMessage.mockResolvedValue(null);
    mgr.maybeClassifyNewMessage({ id: 'acct', antispam_enabled: 1 }, 'msg-2', undefined);
    expect(classifyAndTagMessage).toHaveBeenCalledWith('msg-2', expect.objectContaining({ headers: [] }));
  });

  it('swallows pipeline failures — sync must never break on classification', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const mgr = new ImapManager(null);
    classifyAndTagMessage.mockRejectedValue(new Error('boom'));
    expect(() => mgr.maybeClassifyNewMessage({ id: 'acct', antispam_enabled: true }, 'msg-3', {})).not.toThrow();
    await new Promise(r => setTimeout(r, 0));
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('does not defer the auto-move on normal ingest (the sync path)', () => {
    const mgr = new ImapManager(null);
    classifyAndTagMessage.mockResolvedValue({ verdict: 'spam' });
    mgr.maybeClassifyNewMessage({ id: 'acct', antispam_enabled: true }, 'msg-4', {});
    expect(classifyAndTagMessage.mock.calls[0][1].deferAutoMove).toBe(false);
  });

  it('forwards deferAutoMove for the backfill path', () => {
    const mgr = new ImapManager(null);
    classifyAndTagMessage.mockResolvedValue({ verdict: 'spam' });
    mgr.maybeClassifyNewMessage(
      { id: 'acct', antispam_enabled: true }, 'msg-5', {}, { deferAutoMove: true },
    );
    expect(classifyAndTagMessage.mock.calls[0][1].deferAutoMove).toBe(true);
  });

  it('serializes auto-moves per account — one in flight, the rest queued', async () => {
    const mgr = new ImapManager(null);
    let releaseFirst;
    const firstStarted = new Promise(resolve => { releaseFirst = resolve; });
    const started = [];
    const move = vi.spyOn(mgr, 'moveMessage').mockImplementation(async (_acct, uid) => {
      started.push(uid);
      if (uid === 1) await firstStarted;
      return uid + 1000;
    });
    classifyAndTagMessage.mockResolvedValue({ verdict: 'spam' });
    mgr.maybeClassifyNewMessage({ id: 'acct', antispam_enabled: true }, 'msg-6', {});
    mgr.maybeClassifyNewMessage({ id: 'acct', antispam_enabled: true }, 'msg-7', {});
    const facades = classifyAndTagMessage.mock.calls.map(call => call[1].imap);

    const p1 = facades[0].moveMessage({ id: 'acct' }, 1, 'INBOX', 'Junk');
    const p2 = facades[1].moveMessage({ id: 'acct' }, 2, 'INBOX', 'Junk');
    await new Promise(r => setTimeout(r, 0));
    // Only the first move reached the pool: the second is waiting for the slot, so a
    // burst of classified messages cannot fan out concurrent moves (and overflow logins).
    expect(started).toEqual([1]);

    releaseFirst();
    await expect(p1).resolves.toBe(1001);
    await expect(p2).resolves.toBe(1002);
    expect(started).toEqual([1, 2]);
    expect(mgr._autoMoveSem.activeCount('acct')).toBe(0);
    move.mockRestore();
  });

  it('releases the per-account slot after a failed move', async () => {
    const mgr = new ImapManager(null);
    const move = vi.spyOn(mgr, 'moveMessage')
      .mockRejectedValueOnce(new Error('IMAP down'))
      .mockResolvedValue(42);
    classifyAndTagMessage.mockResolvedValue({ verdict: 'spam' });
    mgr.maybeClassifyNewMessage({ id: 'acct', antispam_enabled: true }, 'msg-8', {});
    const { imap } = classifyAndTagMessage.mock.calls[0][1];

    await expect(imap.moveMessage({ id: 'acct' }, 1, 'INBOX', 'Junk')).rejects.toThrow('IMAP down');
    expect(mgr._autoMoveSem.activeCount('acct')).toBe(0);
    // A failed move must not wedge the account: the next one goes through.
    await expect(imap.moveMessage({ id: 'acct' }, 2, 'INBOX', 'Junk')).resolves.toBe(42);
    move.mockRestore();
  });
});

// #892: a thread id taken from an oversized References or In-Reply-To entry overflowed the
// thread_key btree indexes, so the message never imported. Each candidate is cut like the
// Message-ID column (500 characters), which also keeps it equal to its parent's stored Message-ID.
describe('computeThreadId caps oversized reference ids (#892)', () => {
  beforeEach(() => { query.mockReset(); });

  it('a provisional thread id from a huge first reference is cut to 500 characters', async () => {
    const huge = `<${'r'.repeat(9000)}@example.com>`;
    query.mockResolvedValueOnce({ rows: [] });
    const id = await computeThreadId('acct-1', '<m@example.com>', null, `${huge} <p@example.com>`, 'Hi');
    expect(id).toBe(huge.slice(0, 500));
    expect(query.mock.calls[0][1][1]).toEqual([huge.slice(0, 500), '<p@example.com>']);
  });

  it('a huge In-Reply-To is looked up as its capped form, so it finds the stored parent', async () => {
    const huge = `<${'q'.repeat(9000)}@example.com>`;
    query.mockResolvedValueOnce({ rows: [{ message_id: huge.slice(0, 500), thread_id: 'root-thread' }] });
    const id = await computeThreadId('acct-1', '<m@example.com>', huge, null, 'Re: Hi');
    expect(id).toBe('root-thread');
  });
});

describe('computeThreadId subject fallback requires a shared correspondent (#468)', () => {
  const ACCOUNT = 'acct-1';
  const OWNER = 'me@example.com';

  // The fallback only runs for messages with no References and no In-Reply-To, so every
  // case here passes null for both.
  const noHeaders = [null, null];

  beforeEach(() => {
    query.mockReset();
    getAccountAddresses.mockReset();
    getAccountAddresses.mockResolvedValue([OWNER]);
  });

  it('does not merge two senders who only have the account owner in common', async () => {
    // The report: PayPal and an unrelated sender used the same subject, and MailFlow
    // threaded them together.
    query.mockResolvedValueOnce({
      rows: [{
        thread_id: 'paypal-thread',
        from_email: 'service@paypal.com',
        to_addresses: [{ email: OWNER }],
        cc_addresses: [],
      }],
    });

    const id = await computeThreadId(ACCOUNT, '<new@other.com>', ...noHeaders, 'Login attempt', {
      fromEmail: 'alerts@other.com',
      to: [{ email: OWNER }],
      cc: [],
      own: OWNER,
    });

    expect(id).toBe('<new@other.com>'); // its own message id: a new thread
  });

  it('still threads a reply from the other party, which is why the fallback exists', async () => {
    query.mockResolvedValueOnce({
      rows: [{
        thread_id: 'project-thread',
        from_email: 'anna@partner.com',
        to_addresses: [{ email: OWNER }],
        cc_addresses: [],
      }],
    });

    // Our own reply, sent to Anna, with the headers stripped by the client.
    const id = await computeThreadId(ACCOUNT, '<reply@example.com>', ...noHeaders, 'RE: Project update', {
      fromEmail: OWNER,
      to: [{ email: 'anna@partner.com' }],
      cc: [],
      own: OWNER,
    });

    expect(id).toBe('project-thread');
  });

  it('matches on a cc participant, not just from and to', async () => {
    query.mockResolvedValueOnce({
      rows: [{
        thread_id: 'cc-thread',
        from_email: 'anna@partner.com',
        to_addresses: [{ email: OWNER }],
        cc_addresses: [{ email: 'bob@partner.com' }],
      }],
    });

    const id = await computeThreadId(ACCOUNT, '<x@partner.com>', ...noHeaders, 'Quarterly numbers', {
      fromEmail: 'bob@partner.com',
      to: [{ email: OWNER }],
      cc: [],
      own: OWNER,
    });

    expect(id).toBe('cc-thread');
  });

  it('skips a non-matching candidate and joins a later one that does share a correspondent', async () => {
    query.mockResolvedValueOnce({
      rows: [
        { thread_id: 'stranger', from_email: 'noreply@bank.com', to_addresses: [{ email: OWNER }], cc_addresses: [] },
        { thread_id: 'real', from_email: 'anna@partner.com', to_addresses: [{ email: OWNER }], cc_addresses: [] },
      ],
    });

    const id = await computeThreadId(ACCOUNT, '<y@partner.com>', ...noHeaders, 'Re: Status', {
      fromEmail: 'anna@partner.com',
      to: [{ email: OWNER }],
      cc: [],
      own: OWNER,
    });

    expect(id).toBe('real');
  });

  it('is case insensitive about addresses', async () => {
    query.mockResolvedValueOnce({
      rows: [{ thread_id: 't', from_email: 'Anna@Partner.com', to_addresses: [{ email: OWNER }], cc_addresses: [] }],
    });

    const id = await computeThreadId(ACCOUNT, '<z@partner.com>', ...noHeaders, 'Re: Status', {
      fromEmail: 'anna@PARTNER.COM', to: [], cc: [], own: OWNER.toUpperCase(),
    });

    expect(id).toBe('t');
  });

  it('parses address columns that arrive as JSON strings', async () => {
    query.mockResolvedValueOnce({
      rows: [{
        thread_id: 'legacy',
        from_email: 'anna@partner.com',
        to_addresses: JSON.stringify([{ email: OWNER }]),
        cc_addresses: '[]',
      }],
    });

    const id = await computeThreadId(ACCOUNT, '<w@partner.com>', ...noHeaders, 'Re: Status', {
      fromEmail: 'anna@partner.com', to: [], cc: [], own: OWNER,
    });

    expect(id).toBe('legacy');
  });

  it('starts a new thread when the message has no correspondent but the owner', async () => {
    // A message to nobody but the account itself cannot be matched on participants, so it
    // must not fall back to subject-only matching.
    const id = await computeThreadId(ACCOUNT, '<self@example.com>', ...noHeaders, 'Notes to self', {
      fromEmail: OWNER, to: [{ email: OWNER }], cc: [], own: OWNER,
    });

    expect(id).toBe('<self@example.com>');
    expect(query).not.toHaveBeenCalled(); // no point querying with nothing to match on
  });

  it('treats an alias as the account\'s own address, not a shared correspondent', async () => {
    // An alias is typically a shared address like support@, which is exactly where unrelated
    // automated mail lands. If it counted as a correspondent it would merge that mail back
    // together and reintroduce the bug for alias users.
    // A fresh account id, because the own-address lookup is memoized per account for five
    // minutes and the earlier cases already cached acct-1 without an alias.
    const ALIAS_ACCOUNT = 'acct-alias';
    getAccountAddresses.mockResolvedValue([OWNER, 'support@example.com']);
    query.mockResolvedValueOnce({
      rows: [{
        thread_id: 'paypal-thread',
        from_email: 'service@paypal.com',
        to_addresses: [{ email: 'support@example.com' }],
        cc_addresses: [],
      }],
    });

    const id = await computeThreadId(ALIAS_ACCOUNT, '<new@other.com>', ...noHeaders, 'Login attempt', {
      fromEmail: 'alerts@other.com',
      to: [{ email: 'support@example.com' }],
      cc: [],
      own: OWNER,
    });

    expect(id).toBe('<new@other.com>'); // a new thread, not paypal-thread
  });

  it('does not treat a shared recipient as a shared correspondent', async () => {
    // The hole in the first version of this fix. Both messages are addressed to the same
    // third party, here a forwarding address that is neither the account login nor an alias.
    // Two unrelated senders writing to it have it in common, which is not correspondence:
    // forwarded mail, catch-all domains, mailing lists and BCC all produce this.
    const FWD_ACCOUNT = 'acct-forwarded';
    getAccountAddresses.mockResolvedValue(['forward@example.com']);
    query.mockResolvedValueOnce({
      rows: [{
        thread_id: 'storage-alert-thread',
        from_email: 'alert-3385@lxisa.zub',
        to_addresses: [{ email: 'me@example.com' }],
        cc_addresses: [],
      }],
    });

    const id = await computeThreadId(FWD_ACCOUNT, '<second@yxcoi.isj>', ...noHeaders, 'Action required: storage 100% full', {
      fromEmail: 'alert-6476@yxcoi.isj',
      to: [{ email: 'me@example.com' }],
      cc: [],
      own: 'forward@example.com',
    });

    expect(id).toBe('<second@yxcoi.isj>'); // its own thread, not the first sender's
  });

  it('threads a reply because the other party sent one and received the other', async () => {
    const REPLY_ACCOUNT = 'acct-reply-direction';
    getAccountAddresses.mockResolvedValue([OWNER]);
    query.mockResolvedValueOnce({
      rows: [{
        thread_id: 'anna-thread',
        from_email: 'anna@partner.com',
        to_addresses: [{ email: OWNER }],
        cc_addresses: [],
      }],
    });

    // Our own reply to Anna, headers stripped: she is our recipient and their sender.
    const id = await computeThreadId(REPLY_ACCOUNT, '<mine@example.com>', ...noHeaders, 'RE: Status', {
      fromEmail: OWNER,
      to: [{ email: 'anna@partner.com' }],
      cc: [],
      own: OWNER,
    });

    expect(id).toBe('anna-thread');
  });

  it('never reaches the fallback when the message carries threading headers', async () => {
    query.mockResolvedValueOnce({ rows: [{ message_id: '<root@x.com>', thread_id: 'header-thread' }] });

    const id = await computeThreadId(ACCOUNT, '<reply@x.com>', '<root@x.com>', '<root@x.com>', 'Anything', {
      fromEmail: 'someone@nowhere.com', to: [], cc: [], own: OWNER,
    });

    expect(id).toBe('header-thread');
  });
});

describe('computeThreadId subject fallback needs evidence of a reply (#649)', () => {
  const ACCOUNT = 'acct-649';
  const OWNER = 'me@example.com';
  const noHeaders = [null, null];
  const SUBJECT = 'Order Confirmation for Eldridge from King David';

  beforeEach(() => {
    query.mockReset();
    getAccountAddresses.mockReset();
    getAccountAddresses.mockResolvedValue([OWNER]);
  });

  it('starts a new thread for the same sender and subject without a reply prefix', async () => {
    // The report: every receipt for the same restaurant joined the one before it. A sender
    // that is not obviously no-reply, so this is the same-sender rule on its own.
    query.mockResolvedValueOnce({
      rows: [{ thread_id: 'first-receipt', from_email: 'orders@shop.example', to_addresses: [{ email: OWNER }], cc_addresses: [] }],
    });

    const id = await computeThreadId(ACCOUNT, '<receipt-2@shop.example>', ...noHeaders, SUBJECT, {
      fromEmail: 'orders@shop.example', to: [{ email: OWNER }], cc: [], own: OWNER,
    });

    expect(id).toBe('<receipt-2@shop.example>');
  });

  it('still joins the same sender when the subject carries a reply prefix', async () => {
    // Someone following up on their own earlier message from a client that drops headers.
    query.mockResolvedValueOnce({
      rows: [{ thread_id: 'anna-thread', from_email: 'anna@partner.com', to_addresses: [{ email: OWNER }], cc_addresses: [] }],
    });

    const id = await computeThreadId(ACCOUNT, '<again@partner.com>', ...noHeaders, 'AW: Lunch on Friday', {
      fromEmail: 'anna@partner.com', to: [{ email: OWNER }], cc: [], own: OWNER,
    });

    expect(id).toBe('anna-thread');
  });

  it('joins an exchange between two parties even without a prefix', async () => {
    // Bob answers a message he was copied on, keeping the subject as it was.
    query.mockResolvedValueOnce({
      rows: [{
        thread_id: 'numbers-thread',
        from_email: 'anna@partner.com',
        to_addresses: [{ email: OWNER }],
        cc_addresses: [{ email: 'bob@partner.com' }],
      }],
    });

    const id = await computeThreadId(ACCOUNT, '<bob@partner.com>', ...noHeaders, 'Quarterly numbers', {
      fromEmail: 'bob@partner.com', to: [{ email: 'anna@partner.com' }], cc: [], own: OWNER,
    });

    expect(id).toBe('numbers-thread');
  });

  it('does not count a sender addressing its own mail to itself as an exchange', async () => {
    // Bulk senders often put their own address in To and BCC everyone. That made each such
    // message look like an answer to the one before it.
    query.mockResolvedValueOnce({
      rows: [{ thread_id: 'digest-1', from_email: 'digest@news.example', to_addresses: [{ email: 'digest@news.example' }], cc_addresses: [] }],
    });

    const id = await computeThreadId(ACCOUNT, '<digest-2@news.example>', ...noHeaders, 'Your weekly digest', {
      fromEmail: 'digest@news.example', to: [{ email: 'digest@news.example' }], cc: [], own: OWNER,
    });

    expect(id).toBe('<digest-2@news.example>');
  });

  it('never uses the fallback for bulk mail, even with a reply prefix', async () => {
    const id = await computeThreadId(ACCOUNT, '<list-2@lists.example>', ...noHeaders, 'Re: Weekly update', {
      fromEmail: 'anna@partner.com', to: [{ email: OWNER }], cc: [], own: OWNER, isBulk: true,
    });

    expect(id).toBe('<list-2@lists.example>');
    expect(query).not.toHaveBeenCalled();
  });

  it.each([
    'no-reply@doordash.com',
    'noreply@example.com',
    'NoReply@Example.com',
    'donotreply@bank.example',
    'do-not-reply@bank.example',
    'do_not_reply@bank.example',
    'no-reply-orders@shop.example',
    'noreply+alerts@shop.example',
  ])('never uses the fallback for a no-reply sender (%s)', async (from) => {
    const id = await computeThreadId(ACCOUNT, '<alert-2@example.com>', ...noHeaders, `Re: ${SUBJECT}`, {
      fromEmail: from, to: [{ email: OWNER }], cc: [], own: OWNER,
    });

    expect(id).toBe('<alert-2@example.com>');
    expect(query).not.toHaveBeenCalled();
  });

  it('does not mistake an address that merely contains "reply" for a no-reply one', async () => {
    query.mockResolvedValueOnce({
      rows: [{ thread_id: 'reply-thread', from_email: 'replyteam@partner.com', to_addresses: [{ email: OWNER }], cc_addresses: [] }],
    });

    const id = await computeThreadId(ACCOUNT, '<r2@partner.com>', ...noHeaders, 'RE: Contract', {
      fromEmail: 'replyteam@partner.com', to: [{ email: OWNER }], cc: [], own: OWNER,
    });

    expect(id).toBe('reply-thread');
  });

  it('does not count bulk or no-reply mail sent to a sender as an exchange with that sender', async () => {
    // Anna writes without a prefix. A newsletter and a no-reply notice were addressed to her,
    // which would pass for an exchange, but they are not something she answers. The third
    // candidate, Bob's message to her, is an ordinary exchange.
    query.mockResolvedValueOnce({
      rows: [
        { thread_id: 'bulk', from_email: 'news@shop.example', to_addresses: [{ email: 'anna@partner.com' }], cc_addresses: [], is_bulk: true },
        { thread_id: 'no-reply', from_email: 'no-reply@shop.example', to_addresses: [{ email: 'anna@partner.com' }], cc_addresses: [], is_bulk: false },
        { thread_id: 'bob', from_email: 'bob@partner.com', to_addresses: [{ email: 'anna@partner.com' }], cc_addresses: [], is_bulk: null },
      ],
    });

    const id = await computeThreadId(ACCOUNT, '<anna@partner.com>', ...noHeaders, 'Order question', {
      fromEmail: 'anna@partner.com', to: [{ email: OWNER }], cc: [], own: OWNER,
    });

    expect(id).toBe('bob');
    expect(query.mock.calls[0][0]).toContain('is_bulk');
  });

  it('starts a new thread when the only exchange is bulk mail sent to the sender', async () => {
    query.mockResolvedValueOnce({
      rows: [{ thread_id: 'bulk', from_email: 'news@shop.example', to_addresses: [{ email: 'anna@partner.com' }], cc_addresses: [], is_bulk: true }],
    });

    const id = await computeThreadId(ACCOUNT, '<anna2@partner.com>', ...noHeaders, 'Order question', {
      fromEmail: 'anna@partner.com', to: [{ email: OWNER }], cc: [], own: OWNER,
    });

    expect(id).toBe('<anna2@partner.com>');
  });

  it.each([
    ['bulk', 'team@vendor.example', true],
    ['no-reply', 'no-reply@vendor.example', false],
  ])('still threads a header-less reply sent to a %s sender', async (_kind, from, isBulk) => {
    // Our "RE: Survey" from a client that drops headers, sent to the address the survey came
    // from. Also the shape of a header-less reply to a mailing-list post.
    query.mockResolvedValueOnce({
      rows: [{ thread_id: 'survey', from_email: from, to_addresses: [{ email: OWNER }], cc_addresses: [], is_bulk: isBulk }],
    });

    const id = await computeThreadId(ACCOUNT, `<re-${_kind}@example.com>`, ...noHeaders, 'RE: Survey', {
      fromEmail: OWNER, to: [{ email: from }], cc: [], own: OWNER,
    });

    expect(id).toBe('survey');
  });

  it('leaves header threading alone, even for bulk mail from a no-reply sender', async () => {
    query.mockResolvedValueOnce({ rows: [{ message_id: '<order@doordash.com>', thread_id: 'order-thread' }] });

    const id = await computeThreadId(ACCOUNT, '<update@doordash.com>', '<order@doordash.com>', '<order@doordash.com>', SUBJECT, {
      fromEmail: 'no-reply@doordash.com', to: [{ email: OWNER }], cc: [], own: OWNER, isBulk: true,
    });

    expect(id).toBe('order-thread');
  });
});

// The ingest paths have to hand computeThreadId the parsed bulk flag, or bulk mail without
// threading headers would still reach the subject fallback (#649). Each path is driven with a
// header-less message from an ordinary sender, so the only thing that keeps the fallback's
// candidate query from running is the flag.
describe('ingest paths pass isBulk to computeThreadId (#649)', () => {
  const subjectFallbackRan = () => query.mock.calls.some(([sql]) => String(sql).includes('normalized_subject = $3'));
  const parsedMessage = (isBulk) => ({
    uid: 5, messageId: `<digest-${isBulk}@news.example>`, subject: 'Weekly digest',
    fromName: 'News', fromEmail: 'news@news.example', to: [{ email: 'me@example.com' }], cc: [], replyTo: [],
    inReplyTo: null, references: null, date: new Date('2026-10-01T10:00:00Z'), snippet: 'hi',
    isRead: true, isStarred: false, hasAttachments: false, flags: ['\\Seen'], isBulk, parsedHeaders: {},
  });
  let seq = 0;
  const freshAccount = () => ({
    id: `acct-649-wiring-${++seq}`, user_id: 'user-1', email_address: 'me@example.com', enabled: true,
    gtd_enabled: false, categorization_enabled: false, imap_host: 'imap.example.com', imap_port: 993,
    imap_tls: true, auth_user: 'me', auth_pass: 'enc',
  });

  beforeEach(() => {
    query.mockReset();
    parseMessage.mockReset();
    getAccountAddresses.mockReset();
    getAccountAddresses.mockResolvedValue(['me@example.com']);
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it.each([true, false])('sync (isBulk %s)', async (isBulk) => {
    const account = freshAccount();
    invalidateGtdConfigCache(account.id);
    const client = {
      noop: vi.fn(async () => true),
      getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }),
      mailbox: { exists: 1, uidValidity: 100, highestModseq: 500n },
      fetch: vi.fn(async function* () { yield { uid: 5 }; }),
    };
    query.mockImplementation(async (sql) => {
      if (sql.includes('SELECT uid_validity, highest_modseq, notify_from_uid, notify_uid_validity FROM folders')) return { rows: [{ uid_validity: 100, highest_modseq: '500' }] };
      if (sql.includes('COUNT(*) FILTER (WHERE is_read = false)')) return { rows: [{ n: 0 }] };
      if (sql.includes('COALESCE(MAX(uid), 0)')) return { rows: [{ max_uid: 0 }] };
      if (sql.includes('SELECT gtd_enabled, gtd_folders FROM email_accounts')) return { rows: [{ gtd_enabled: false, gtd_folders: {} }] };
      if (sql.includes("preferences->>'categorizationEnabled'")) return { rows: [{ val: false }] };
      if (sql.includes('INSERT INTO messages')) return { rows: [{ id: 'msg-1', is_new: true }] };
      return { rows: [] };
    });
    parseMessage.mockResolvedValue(parsedMessage(isBulk));

    await ImapManager.prototype.syncMessages.call({ maybeClassifyNewMessage: vi.fn() }, account, client, 'Watch', 50, false, true);

    expect(query.mock.calls.some(([sql]) => sql.includes('INSERT INTO messages'))).toBe(true);
    expect(subjectFallbackRan()).toBe(!isBulk);
  });

  it.each([true, false])('backfill (isBulk %s)', async (isBulk) => {
    const account = freshAccount();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    ImapFlow.mockImplementation(function () {
      const client = new EventEmitter();
      client.usable = true;
      client.connect = vi.fn(() => Promise.resolve());
      client.logout = vi.fn(() => Promise.resolve());
      client.close = vi.fn();
      client.noop = vi.fn(() => Promise.resolve());
      client.mailbox = { exists: 1, uidValidity: 7 };
      client.getMailboxLock = vi.fn(async () => ({ release: vi.fn() }));
      client.search = vi.fn(async () => [5]);
      client.fetch = vi.fn(async function* () { yield { uid: 5 }; });
      return client;
    });
    getConnectionPolicy.mockResolvedValue({ allowPrivateHosts: true, allowInsecureTls: true });
    resolveForConnection.mockResolvedValue({ host: '127.0.0.1', addresses: ['127.0.0.1'], servername: null });
    query.mockImplementation(async (sql) => {
      if (sql.includes('FROM email_accounts WHERE id = $1')) return { rows: [account] };
      if (sql.includes('COUNT(*) as count')) return { rows: [{ count: '0', max_uid: 0 }] };
      if (sql.includes("preferences->>'categorizationEnabled'")) return { rows: [{ val: false }] };
      if (sql.includes('INSERT INTO messages')) return { rows: [{ id: 'msg-1', is_new: true }] };
      return { rows: [] };
    });
    parseMessage.mockResolvedValue(parsedMessage(isBulk));

    const mgr = new ImapManager({ clients: new Set() });
    mgr.maybeClassifyNewMessage = vi.fn();
    await mgr.backfillMessages(account, 'INBOX');

    expect(error).not.toHaveBeenCalled();
    expect(query.mock.calls.some(([sql]) => sql.includes('INSERT INTO messages'))).toBe(true);
    expect(subjectFallbackRan()).toBe(!isBulk);
  });

  it.each([true, false])('reply draft ingest (isBulk %s)', async (isBulk) => {
    const account = freshAccount();
    parseMessage.mockResolvedValue(parsedMessage(isBulk));
    query.mockImplementation(async () => ({ rows: [{ id: 'row-1' }] }));

    await Object.create(ImapManager.prototype)._ingestDraftUidWithClient(account, 'Drafts', 5,
      { mailbox: { uidValidity: 9n } }, { headers: Buffer.from('headers'), bodyStructure: { type: 'text/plain' } });

    expect(query.mock.calls.some(([sql]) => sql.includes('INSERT INTO messages'))).toBe(true);
    expect(subjectFallbackRan()).toBe(!isBulk);
  });
});

// ── Backfill error text (#474 follow-up) ─────────────────────────────────────
//
// imapflow rejects every failed IMAP command with the same Error('Command failed'), so a
// log site using err.message explains nothing. v3.5.3 converted the log sites to
// extractImapError but missed the backfill catch, and the reporter's post-upgrade logs
// still showed "Backfill failed for .../Sent: Command failed" with the server's reason
// discarded.
//
// This drives the real catch in backfillMessages rather than inspecting the source: the
// first awaited call inside the try is a query(), so rejecting it with an imapflow-shaped
// error reaches the catch the same way a failed FETCH does.
describe('backfillMessages — error text (#474)', () => {
  const imapFailure = () => Object.assign(new Error('Command failed'), {
    responseText: 'AUTHENTICATE Server error - Please try again later',
    serverResponseCode: 'UNAVAILABLE',
  });

  let mgr;
  let spy;
  beforeEach(() => {
    mgr = new ImapManager({ clients: new Set() });
    spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('logs the server explanation and response code, not the bare Command failed', async () => {
    query.mockReset();
    query.mockRejectedValue(imapFailure());

    await mgr.backfillMessages({ id: 'acc-1', user_id: 'u1', imap_host: 'imap.mail.yahoo.com' }, 'Sent');

    const line = spy.mock.calls.map(args => args.join(' ')).find(s => s.includes('Backfill failed'));
    expect(line).toBeTruthy();
    expect(line).toContain('[UNAVAILABLE]');
    expect(line).toContain('AUTHENTICATE Server error');
    expect(line).not.toContain('Command failed');
  });

  it('releases the per-folder guard so a later backfill can run', async () => {
    query.mockReset();
    query.mockRejectedValue(imapFailure());
    await mgr.backfillMessages({ id: 'acc-1', user_id: 'u1' }, 'Sent');
    expect(mgr.backfillRunning.has('acc-1:Sent')).toBe(false);
  });
});

// ── Backfill reconnect that cannot succeed ───────────────────────────────────
//
// A failed reconnect inside the batch loop slept and retried the same batch with no bound,
// and the loop's liveness probe only checked that the account row still existed. So an
// account disabled mid-run (openBfClient refuses it) or a login the provider now rejects
// looped until restart, holding the folder's backfill guard and, under backfillAllFolders,
// one of the host's two background-connection slots. Once such a walk can end, its finally
// must not start the two follow-up jobs, since each opens a login of its own.
describe('backfill — a reconnect that cannot succeed', () => {
  let acct, serverUids;
  const TEN_MINUTES = 10 * 60 * 1000;
  const manager = () => ({ backfillRunning: new Set(), broadcast: vi.fn(), pluginFacade: {},
    _secondaryConnectBlocked: () => null, _noteSecondaryRefusal: vi.fn(), maybeClassifyNewMessage: vi.fn() });
  // The whole walk, with the real backoff so the walk's own refusal is what its finally sees.
  // The follow-up jobs are spies: what matters is whether they start.
  const walkManager = () => ({ ...manager(), backfillAllRunning: new Set(), _bgConnSem: createKeyedSemaphore(2),
    backfillMessages: ImapManager.prototype.backfillMessages,
    _connectCooldown: new Map(), _secondaryCooldown: new Map(),
    _secondaryConnectBlocked: ImapManager.prototype._secondaryConnectBlocked,
    _noteSecondaryRefusal: ImapManager.prototype._noteSecondaryRefusal,
    refreshBulkFlags: vi.fn().mockResolvedValue(), startSnippetIndexer: vi.fn().mockResolvedValue() });
  const rejectedLogin = () => Object.assign(new Error('Command failed'), {
    responseText: 'Invalid credentials (Failure)', serverResponseCode: 'AUTHENTICATIONFAILED' });
  const serverDown = () => Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:993'), { code: 'ECONNREFUSED' });
  function client({ connect, fetch }) {
    return Object.assign(new EventEmitter(), {
      mailbox: { exists: serverUids.length, uidValidity: 1 },
      connect, close: vi.fn(), logout: vi.fn().mockResolvedValue(),
      getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }),
      search: vi.fn(async () => serverUids),
      fetch,
    });
  }
  function start(mgr, method = 'backfillMessages') {
    const run = { settled: false };
    ImapManager.prototype[method].call(mgr, acct, 'INBOX').then(() => { run.settled = true; });
    return run;
  }
  // The first session drops on its first FETCH, and every login after that fails with `failure`.
  function dropThenFail(failure) {
    let logins = 0;
    ImapFlow.mockImplementation(function () {
      const first = ++logins === 1;
      return client({
        connect: first ? vi.fn().mockResolvedValue() : vi.fn().mockRejectedValue(failure()),
        fetch: vi.fn(async function* () {
          yield* [];
          throw new Error('Connection closed');
        }),
      });
    });
  }
  // Every login works, and the account is switched off while the first batch is fetched.
  function disableDuringFirstBatch() {
    let fetches = 0;
    ImapFlow.mockImplementation(function () {
      return client({
        connect: vi.fn().mockResolvedValue(),
        fetch: vi.fn(async function* (range) {
          fetches++;
          for (const uid of range.split(',').map(Number)) yield { uid, flags: new Set() };
          acct.enabled = false;
        }),
      });
    });
    return () => fetches;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    acct = { id: 'bf-stuck', user_id: 'u1', enabled: true, imap_host: 'imap.example.com', imap_port: 993,
      imap_tls: true, auth_user: 'u', auth_pass: 'enc', email_address: 'u@example.com' };
    getConnectionPolicy.mockResolvedValue({ allowPrivateHosts: true });
    resolveForConnection.mockResolvedValue({ host: '127.0.0.1', addresses: ['127.0.0.1'] });
    parseMessage.mockImplementation(async m => ({ uid: m.uid, messageId: `<m${m.uid}@example.com>`, subject: 's',
      fromEmail: 'a@example.com', to: [], cc: [], replyTo: [], date: new Date('2026-09-01'),
      isRead: true, flags: [], parsedHeaders: {} }));
    query.mockReset();
    query.mockImplementation(async sql => {
      // SELECT * returns the row whatever its state (openBfClient checks enabled itself);
      // a probe that filters on enabled sees nothing once the account is switched off.
      if (sql.includes('FROM email_accounts')) return { rows: sql.includes('AND enabled') && !acct.enabled ? [] : [acct] };
      if (sql.includes('SELECT uid_validity')) return { rows: [{ uid_validity: 1 }] };
      if (sql.includes('COUNT(*) as count')) return { rows: [{ count: 0, max_uid: 0 }] };
      if (sql.includes('INSERT INTO messages')) return { rows: [{ id: 'row', is_new: false }] };
      return { rows: [] };
    });
    ImapFlow.mockReset();
  });
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); });

  it('stops at the next batch when the account is disabled mid-run', async () => {
    // Enough UIDs to outlast one connection, so without the probe the loop reaches the
    // periodic reconnect that openBfClient refuses for a disabled account.
    const { batchSize, batchesPerConn } = providerProfile(acct);
    serverUids = Array.from({ length: batchSize * batchesPerConn + 1 }, (_, k) => k + 1);
    const fetches = disableDuringFirstBatch();
    const mgr = manager();
    const run = start(mgr);
    await vi.advanceTimersByTimeAsync(TEN_MINUTES);

    expect(run.settled).toBe(true);
    expect(fetches()).toBe(1);                 // no further batch runs for a disabled account
    expect(ImapFlow).toHaveBeenCalledTimes(1); // and no fresh login is attempted for it
    expect(mgr.backfillRunning.size).toBe(0);
  });

  // A changed password or revoked OAuth grant is recognised and arms the backoff. A server
  // that is down matches neither isConnectionRefusal nor isAuthFailure, so it arms nothing,
  // and the cap has to end the run all the same.
  it.each([
    ['a rejected login', rejectedLogin, '[AUTHENTICATIONFAILED] Invalid credentials (Failure)', true],
    ['an unreachable server', serverDown, 'connect ECONNREFUSED 127.0.0.1:993', false],
  ])('gives up after three failed reconnects (%s) instead of retrying forever', async (_, failure, detail, armsBackoff) => {
    serverUids = Array.from({ length: 150 }, (_, k) => k + 1);
    dropThenFail(failure);
    const mgr = manager();
    const run = start(mgr);
    await vi.advanceTimersByTimeAsync(TEN_MINUTES);

    expect(run.settled).toBe(true);
    expect(ImapFlow).toHaveBeenCalledTimes(4); // the first login, then three failed reconnects
    expect(mgr.backfillRunning.size).toBe(0);  // the folder is free for the integrity repair again
    expect(mgr._noteSecondaryRefusal.mock.calls).toEqual(armsBackoff ? [[acct]] : []);
    // Each retry and the final line carry the server's reason, not imapflow's 'Command failed'.
    const errors = console.error.mock.calls.map(args => args.join(' '));
    const retries = errors.filter(line => line.includes('Backfill reconnect failed'));
    expect(retries).not.toHaveLength(0);
    for (const line of retries) expect(line).toContain(detail);
    expect(errors.find(line => line.includes('Backfill failed'))).toContain(detail);
  });

  it('still recovers in place when a reconnect succeeds between failures', async () => {
    serverUids = [1, 2, 3];
    // Logins go ok, rejected, rejected, ok, rejected, ok, and the first two sessions drop on
    // FETCH to force each reconnect. Three rejections in all but never three in a row, so the
    // count must start over after each login that works, and the run must finish.
    const accepted = [true, false, false, true, false, true];
    let logins = 0;
    ImapFlow.mockImplementation(function () {
      const n = ++logins;
      return client({
        connect: accepted[n - 1] ? vi.fn().mockResolvedValue() : vi.fn().mockRejectedValue(rejectedLogin()),
        fetch: vi.fn(async function* (range) {
          if (n < accepted.length) throw new Error('Connection closed');
          for (const uid of range.split(',').map(Number)) yield { uid, flags: new Set() };
        }),
      });
    });
    const mgr = manager();
    const run = start(mgr);
    await vi.advanceTimersByTimeAsync(TEN_MINUTES);

    expect(run.settled).toBe(true);
    expect(ImapFlow).toHaveBeenCalledTimes(accepted.length);
    expect(mgr.broadcast).toHaveBeenCalledWith({ type: 'backfill_complete', accountId: acct.id }, acct.user_id);
    expect(mgr._noteSecondaryRefusal).not.toHaveBeenCalled();
  });

  it('starts no follow-up jobs after a walk stopped by the account being disabled', async () => {
    const { batchSize, batchesPerConn } = providerProfile(acct);
    serverUids = Array.from({ length: batchSize * batchesPerConn + 1 }, (_, k) => k + 1);
    disableDuringFirstBatch();
    const mgr = walkManager();
    const run = start(mgr, 'backfillAllFolders');
    await vi.advanceTimersByTimeAsync(TEN_MINUTES);

    expect(run.settled).toBe(true);
    expect(mgr._bgConnSem.activeCount('imap.example.com')).toBe(0);
    // Each would log in to the disabled account, the snippet indexer to download message bodies.
    expect(mgr.refreshBulkFlags).not.toHaveBeenCalled();
    expect(mgr.startSnippetIndexer).not.toHaveBeenCalled();
  });

  it('starts no follow-up jobs after a walk that ended on rejected logins', async () => {
    serverUids = Array.from({ length: 150 }, (_, k) => k + 1);
    dropThenFail(rejectedLogin);
    const mgr = walkManager();
    const run = start(mgr, 'backfillAllFolders');
    await vi.advanceTimersByTimeAsync(TEN_MINUTES);

    expect(run.settled).toBe(true);
    expect(ImapFlow).toHaveBeenCalledTimes(4);
    // The walk armed the backoff as it ended; another rejected login inside it helps nobody.
    expect(mgr._secondaryCooldown.get(acct.id)?.failures).toBe(1);
    expect(mgr.refreshBulkFlags).not.toHaveBeenCalled();
    expect(mgr.startSnippetIndexer).not.toHaveBeenCalled();
  });

  it('still starts both follow-up jobs after a walk that finishes normally', async () => {
    serverUids = [1, 2, 3];
    ImapFlow.mockImplementation(function () {
      return client({
        connect: vi.fn().mockResolvedValue(),
        fetch: vi.fn(async function* (range) {
          for (const uid of range.split(',').map(Number)) yield { uid, flags: new Set() };
        }),
      });
    });
    const mgr = walkManager();
    const run = start(mgr, 'backfillAllFolders');
    await vi.advanceTimersByTimeAsync(TEN_MINUTES);

    expect(run.settled).toBe(true);
    expect(mgr.refreshBulkFlags).toHaveBeenCalledWith(acct);
    expect(mgr.startSnippetIndexer).toHaveBeenCalledWith(acct);
  });
});

// A folder the server lists as \\Noselect (a parent that only holds folders) cannot be selected,
// so backfilling it failed on every pass. The folder query leaves those out.
describe('backfillAllFolders — skips folders that cannot be selected', () => {
  it('backfills INBOX and the selectable folders only', async () => {
    const FOLDERS = [
      { path: 'Archive', no_select: false },
      { path: 'Reading', no_select: true },
      { path: 'Reading.Later', no_select: false },
    ];
    query.mockReset().mockImplementation(async (sql) => {
      if (/FROM folders WHERE account_id = \$1 AND path != 'INBOX'/.test(sql)) {
        // The folder table answering this query, by its own filter.
        return { rows: FOLDERS.filter(f => !/NOT no_select/.test(sql) || !f.no_select).map(({ path }) => ({ path })) };
      }
      if (/FROM email_accounts WHERE id = \$1 AND enabled/.test(sql)) return { rows: [] };
      return { rows: [] };
    });
    const mgr = new ImapManager(null);
    clearInterval(mgr._healthCheckTimer);
    clearInterval(mgr._snippetSchedulerTimer);
    mgr.backfillMessages = vi.fn(() => Promise.resolve());
    mgr.broadcast = vi.fn();
    await mgr.backfillAllFolders({ id: 'acc-ns', user_id: 'u1', imap_host: 'imap.example.com' });
    expect(mgr.backfillMessages.mock.calls.map(([, folder]) => folder)).toEqual(['INBOX', 'Archive', 'Reading.Later']);
  });
});

// ── Body prefetch circuit breaker (#474 follow-up) ───────────────────────────
//
// prefetchFolderBodies caught each failure and continued to the next UID. Every iteration
// opens its own login (fetchMessageBody retries once on a fresh one), so a provider that
// was refusing turned one refusal into one per remaining message and consumed the account's
// connection budget. The reporter saw prefetch failures repeating across UIDs after
// v3.5.3, followed by 'IMAP connections busy, please retry' on unrelated operations.
describe('prefetchFolderBodies — stops instead of hammering a refusing provider (#474)', () => {
  const YAHOO = { id: 'acc-1', user_id: 'u1', imap_host: 'imap.mail.yahoo.com', enabled: true };
  const UIDS = [101, 102, 103, 104, 105, 106, 107, 108];

  let mgr;
  function arrange(failWith) {
    mgr = new ImapManager({ clients: new Set() });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    query.mockReset();
    query.mockImplementation(async (sql) => {
      if (sql.includes('FROM email_accounts')) return { rows: [YAHOO] };
      if (sql.includes('id = ANY($1::uuid[])')) {
        return { rows: UIDS.map(uid => ({ id: `m-${uid}`, uid, folder: 'INBOX' })) };
      }
      return { rows: [] }; // body-cached check: not cached, so each one is attempted
    });
    mgr.fetchMessageBody = vi.fn(async () => { throw failWith(); });
    vi.spyOn(mgr, '_noteConnectionRefusal').mockImplementation(() => {});
    return mgr;
  }
  afterEach(() => { vi.restoreAllMocks(); });

  // A prefetch leaves the pool's last idle session to the user's click (acquirePooledClient).
  it('fetches each body as background work', async () => {
    const mgr = arrange(() => new Error('Command failed'));
    await mgr.prefetchFolderBodies('acc-1', UIDS.map(u => `m-${u}`));
    expect(mgr.fetchMessageBody).toHaveBeenNthCalledWith(1, YAHOO, 101, 'INBOX', { background: true });
  });

  it('prefetches newly arrived bodies as background work too', async () => {
    const mgr = arrange(() => new Error('Command failed'));
    mgr.fetchMessageBody = vi.fn(async () => ({}));
    await mgr.prefetchNewMessageBodies(YAHOO, [{ id: 'm-101', uid: 101, folder: 'INBOX' }]);
    expect(mgr.fetchMessageBody).toHaveBeenCalledWith(YAHOO, 101, 'INBOX', { background: true });
  });

  it('stops after the FIRST refusal rather than trying every remaining message', async () => {
    const mgr = arrange(() => Object.assign(new Error('Command failed'), {
      responseText: 'AUTHENTICATE Server error - Please try again later',
      serverResponseCode: 'UNAVAILABLE',
    }));

    await mgr.prefetchFolderBodies('acc-1', UIDS.map(u => `m-${u}`));

    expect(mgr.fetchMessageBody).toHaveBeenCalledTimes(1);
  });

  it('does not re-arm a ladder the pool grow already armed (double-count guard, round 5)', async () => {
    // A refusal during a pool GROW arms the ladder inside acquirePooledClient and marks
    // the error before it propagates here. Counting it again would climb two rungs per
    // event, doubling every backoff the reporter's steady-state numbers were tuned on.
    const mgr = arrange(() => Object.assign(new Error('Command failed'), {
      responseText: 'AUTHENTICATE Rate limit hit.',
      serverResponseCode: 'LIMIT',
      secondaryBackoffArmed: true,
    }));

    await mgr.prefetchFolderBodies('acc-1', UIDS.map(u => `m-${u}`));

    expect(mgr.fetchMessageBody).toHaveBeenCalledTimes(1);      // still stops at the first
    expect(mgr._secondaryCooldown.has('acc-1')).toBe(false);    // but counts nothing itself
  });

  it('does NOT back off live sync when a best-effort prefetch is refused', async () => {
    // _connectCooldown gates connectAccount, the health-check reconnect and the poll-only
    // tick. Arming it from here would delay recovery of the user's actual mail flow because
    // a background body fetch was refused, and would inflate the same failure counter that
    // real connect refusals escalate on. The snippet indexer keeps its refusal backoff in a
    // separate host-scoped map for exactly this reason.
    const mgr = arrange(() => Object.assign(new Error('Command failed'), {
      responseText: 'AUTHENTICATE Server error - Please try again later',
      serverResponseCode: 'UNAVAILABLE',
    }));

    await mgr.prefetchFolderBodies('acc-1', UIDS.map(u => `m-${u}`));

    expect(mgr._noteConnectionRefusal).not.toHaveBeenCalled();
    expect(mgr._connectCooldown.has('acc-1')).toBe(false);
    // It IS recorded, on the backoff that gates background connections.
    expect(mgr._secondaryCooldown.has('acc-1')).toBe(true);
  });

  it('skips the run entirely while secondary connections are backed off', async () => {
    const mgr = arrange(() => new Error('unused'));
    mgr._secondaryCooldown.set('acc-1', { until: Date.now() + 30000, failures: 1 });

    await mgr.prefetchFolderBodies('acc-1', UIDS.map(u => `m-${u}`));

    expect(mgr.fetchMessageBody).not.toHaveBeenCalled();
  });

  it('stops at the FIRST rejected AUTHENTICATE and arms the backoff', async () => {
    // Yahoo answers a burst with [AUTHENTICATIONFAILED] on an account whose credentials are
    // fine. It is not a refusal by wording, so if only the refusal test armed the backoff,
    // this loop would be re-entered on the next folder view and spend three more logins,
    // every view, for as long as the provider stayed busy.
    const mgr = arrange(() => Object.assign(new Error('Command failed'), {
      responseText: 'AUTHENTICATE Invalid credentials',
      serverResponseCode: 'AUTHENTICATIONFAILED',
    }));

    await mgr.prefetchFolderBodies('acc-1', UIDS.map(u => `m-${u}`));

    expect(mgr.fetchMessageBody).toHaveBeenCalledTimes(1);
    expect(mgr._secondaryCooldown.has('acc-1')).toBe(true);
    // Still never the account-wide ladder: the user's own login is working.
    expect(mgr._connectCooldown.has('acc-1')).toBe(false);
  });

  it('stops after three consecutive message-level failures WITHOUT arming a backoff', async () => {
    // An expunged UID or a body that will not parse says nothing about the connection, so
    // the next folder view should be free to try again immediately.
    const mgr = arrange(() => new Error('some message-level problem'));

    await mgr.prefetchFolderBodies('acc-1', UIDS.map(u => `m-${u}`));

    expect(mgr.fetchMessageBody).toHaveBeenCalledTimes(PREFETCH_MAX_CONSECUTIVE_ERRORS);
    expect(mgr._secondaryCooldown.has('acc-1')).toBe(false);
    expect(mgr._noteConnectionRefusal).not.toHaveBeenCalled();
  });

  it('does not abort on scattered failures, because the counter resets on success', async () => {
    const mgr = arrange(() => new Error('nope'));
    let n = 0;
    mgr.fetchMessageBody = vi.fn(async () => {
      n += 1;
      if (n % 2 === 1) throw new Error('one bad message');
      return { html: '<p>ok</p>', text: 'ok', attachments: [] };
    });

    await mgr.prefetchFolderBodies('acc-1', UIDS.map(u => `m-${u}`));

    // Alternating failure/success never reaches three in a row, so every message is attempted.
    expect(mgr.fetchMessageBody).toHaveBeenCalledTimes(UIDS.length);
  });
});

// ── Secondary-connection backoff (#474) ──────────────────────────────────────
//
// A provider can accept the sync connection while refusing additional concurrent logins.
// Yahoo does, and #474's logs show the consequence: the folder-status connect is refused
// and arms 30s, the next successful sync tick clears the counter as "healthy again", and
// the following refusal is once more refusal #1. The backoff oscillates at the base delay
// and never reaches one long enough for the provider to recover.
describe('secondary connection backoff (#474)', () => {
  const account = { id: 'acc-1', user_id: 'u1', imap_host: 'imap.mail.yahoo.com' };
  let mgr;
  beforeEach(() => {
    mgr = new ImapManager({ clients: new Set() });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('escalates even though live sync keeps succeeding (the reported loop)', () => {
    const delays = [];
    for (let cycle = 0; cycle < 4; cycle++) {
      delays.push(mgr._noteSecondaryRefusal(account));
      // A successful sync tick: this is the line that used to wipe the counter.
      mgr._connectCooldown.delete(account.id);
    }
    expect(delays).toEqual([...delays].sort((a, b) => a - b));
    expect(delays[3]).toBeGreaterThan(delays[0]);
    expect(mgr._secondaryCooldown.get(account.id).failures).toBe(4);
  });

  it('survives a successful sync clearing the live-sync cooldown (the actual bug)', () => {
    mgr._noteSecondaryRefusal(account);
    // This is the line a successful sync tick runs. It must not speak for secondary work.
    mgr._connectCooldown.delete(account.id);
    expect(mgr._secondaryCooldown.has(account.id)).toBe(true);
  });

  it('IS cleared by an explicit human reconnect, so the button is not a no-op', () => {
    // clearConnectCooldown is the deliberate user action (editing the account, pressing
    // Reconnect). Leaving folder counts and prefetch frozen for up to the cap after someone
    // has asked for a retry makes the button look broken.
    mgr._noteSecondaryRefusal(account);
    mgr.clearConnectCooldown(account.id);
    expect(mgr._secondaryCooldown.has(account.id)).toBe(false);
    expect(mgr._connectCooldown.has(account.id)).toBe(false);
  });

  // Drives the real _withCountClient rather than calling the helper, so the wiring is what
  // is under test. Calling _clearSecondaryCooldown directly passed even with the call site
  // deleted, which proved nothing.
  describe('_withCountClient wiring', () => {
    // These pin the FRESH-LOGIN path, which only a freshStatusLogin provider still takes.
    // Every other provider rides the pool (#474 round 5, #787) — see 'secondary work over
    // the pool' below — so this shadows the describe's Yahoo account with PurelyMail.
    const account = { id: 'acc-count', user_id: 'u1', imap_host: 'imap.purelymail.com' };
    function arrangeConnect(connectImpl) {
      ImapFlow.mockImplementation(function () {
        const client = new EventEmitter();
        client.connect = vi.fn(connectImpl);
        client.logout = vi.fn(() => Promise.resolve());
        client.close = vi.fn();
        return client;
      });
      getConnectionPolicy.mockResolvedValue({ allowPrivateHosts: true, allowInsecureTls: true });
      resolveForConnection.mockResolvedValue({ host: '127.0.0.1', addresses: ['127.0.0.1'], servername: null });
      query.mockResolvedValue({ rows: [{ ...account, enabled: true }] });
      // ImapFlow is a module-level mock shared by every test in this file, so its call
      // history is not ours until we clear it.
      ImapFlow.mockClear();
    }

    it('clears the secondary backoff when the connection succeeds', async () => {
      arrangeConnect(() => Promise.resolve());
      // An expired entry: not blocking any more, but the failure count is still standing.
      mgr._secondaryCooldown.set(account.id, { until: Date.now() - 1, failures: 3 });

      const result = await mgr._withCountClient(account, async () => 'ok');

      expect(result).toBe('ok');
      expect(mgr._secondaryCooldown.has(account.id)).toBe(false);
    });

    it('arms the SECONDARY backoff on a refusal, never the live-sync one', async () => {
      arrangeConnect(() => Promise.reject(Object.assign(new Error('Command failed'), {
        responseText: 'AUTHENTICATE Server error - Please try again later',
        serverResponseCode: 'UNAVAILABLE',
      })));

      await expect(mgr._withCountClient(account, async () => 'ok')).rejects.toThrow();

      expect(mgr._secondaryCooldown.get(account.id)?.failures).toBe(1);
      expect(mgr._connectCooldown.has(account.id)).toBe(false);
    });

    it('clears the backoff when the LOGIN succeeds but the work afterwards fails', async () => {
      // The provider accepting the connection is the entire signal this backoff tracks. An
      // integrity pass or a mailbox open failing afterwards says nothing about whether
      // secondary connections are welcome, and leaving the backoff armed after a login that
      // plainly worked would block the next attempt for no reason.
      arrangeConnect(() => Promise.resolve());
      mgr._secondaryCooldown.set(account.id, { until: Date.now() - 1, failures: 3 });

      await expect(mgr._withCountClient(account, async () => { throw new Error('mailbox open failed'); }))
        .rejects.toThrow('mailbox open failed');

      expect(mgr._secondaryCooldown.has(account.id)).toBe(false);
    });

    it('arms the SECONDARY ladder on a rejected AUTHENTICATE, not the account-wide one', async () => {
      // Routing this to _noteAuthFailure would pause periodic sync for at least five minutes,
      // escalating toward six hours, on an account whose own login is working. A genuinely
      // wrong password is still caught by connectAccount, the reconnect path and the
      // poll-only tick, which each call _noteAuthFailure themselves.
      arrangeConnect(() => Promise.reject(Object.assign(new Error('Command failed'), {
        responseText: 'AUTHENTICATE Invalid credentials',
        serverResponseCode: 'AUTHENTICATIONFAILED',
      })));

      await expect(mgr._withCountClient(account, async () => 'ok')).rejects.toThrow();

      expect(mgr._secondaryCooldown.get(account.id)?.failures).toBe(1);
      expect(mgr._connectCooldown.has(account.id)).toBe(false);
    });

    it('refuses to open while a backoff is active', async () => {
      arrangeConnect(() => Promise.resolve());
      mgr._secondaryCooldown.set(account.id, { until: Date.now() + 30000, failures: 1 });

      await expect(mgr._withCountClient(account, async () => 'ok'))
        .rejects.toThrow(/cooldown active/i);
      expect(ImapFlow).not.toHaveBeenCalled();
    });
  });

  it('blocks secondary work while EITHER backoff is active', () => {
    expect(mgr._secondaryConnectBlocked(account.id)).toBeNull();

    mgr._connectCooldown.set(account.id, { until: Date.now() + 30000, failures: 1 });
    expect(mgr._secondaryConnectBlocked(account.id)).toBeTruthy();

    mgr._connectCooldown.delete(account.id);
    mgr._secondaryCooldown.set(account.id, { until: Date.now() + 30000, failures: 1 });
    expect(mgr._secondaryConnectBlocked(account.id)).toBeTruthy();
  });

  it('does not block once a backoff has expired', () => {
    mgr._secondaryCooldown.set(account.id, { until: Date.now() - 1, failures: 9 });
    expect(mgr._secondaryConnectBlocked(account.id)).toBeNull();
  });
});

// The third 'Command failed' sink #474 exposed. Drives the real catch: _queueObservedFolder
// kicks off a promise chain, so rejecting _refreshObservedFolder reaches the same handler a
// failed IMAP command would.
describe('folder integrity sync error text (#474)', () => {
  it('logs the server explanation rather than the bare Command failed', async () => {
    const mgr = new ImapManager({ clients: new Set() });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    query.mockReset();
    query.mockResolvedValue({ rows: [] });
    mgr._refreshObservedFolder = vi.fn(() => Promise.reject(Object.assign(new Error('Command failed'), {
      responseText: 'AUTHENTICATE Server error - Please try again later',
      serverResponseCode: 'UNAVAILABLE',
    })));

    const queued = mgr._queueObservedFolder(
      { id: 'acc-1', user_id: 'u1', imap_host: 'imap.mail.yahoo.com' }, 'INBOX', {});
    expect(queued).toBe(true);
    // Let the chain settle.
    await new Promise(r => setTimeout(r, 0));
    await new Promise(r => setTimeout(r, 0));

    const line = warn.mock.calls.map(a => a.join(' ')).find(l => l.includes('Folder integrity sync failed'));
    expect(line).toBeTruthy();
    expect(line).toContain('[UNAVAILABLE]');
    expect(line).not.toContain('Command failed');
    vi.restoreAllMocks();
  });
});

// ── Yahoo session budget (#474 follow-up) ────────────────────────────────────
//
// A fresh Yahoo account with a fresh app password had its FIRST secondary login refused
// with [UNAVAILABLE] while the primary session worked: a per-account session ceiling, not
// a throttle (Thunderbird hit the same wall, Mozilla bug 1727971). These pin the pieces
// that make MailFlow open fewer, politer connections against such a provider.
describe('yahoo session budget (#474)', () => {
  const YAHOO = { id: '', user_id: 'u1', imap_host: 'imap.mail.yahoo.com', email_address: 'y@example.test', auth_user: 'y', auth_pass: 'enc' };
  let seq = 100;
  const freshYahoo = () => ({ ...YAHOO, id: `acct-yb-${++seq}` });
  const refusal = () => Object.assign(new Error('Command failed'), {
    responseText: 'AUTHENTICATE Server error - Please try again later',
    serverResponseCode: 'UNAVAILABLE',
  });

  function mockConnect() {
    ImapFlow.mockImplementation(function () {
      const client = new EventEmitter();
      client.usable = true;
      client.connect = vi.fn(() => Promise.resolve());
      client.logout = vi.fn(() => Promise.resolve());
      client.close = vi.fn();
      client.noop = vi.fn(() => Promise.resolve());
      return client;
    });
    getConnectionPolicy.mockResolvedValue({ allowPrivateHosts: true, allowInsecureTls: true });
    resolveForConnection.mockResolvedValue({ host: '127.0.0.1', addresses: ['127.0.0.1'], servername: null });
    ImapFlow.mockClear();
  }
  afterEach(() => { vi.restoreAllMocks(); });

  it('profile: one pooled body connection, no startup pre-warm', () => {
    const profile = providerProfile({ imap_host: 'imap.mail.yahoo.com' });
    expect(profile.poolSize).toBe(1);
    expect(shouldPrewarmPool(profile)).toBe(false);
    // Everyone else keeps today's behavior.
    expect(shouldPrewarmPool(providerProfile({ imap_host: 'imap.example.com' }))).toBe(true);
  });

  it('pool: a second acquire QUEUES for the one Yahoo connection instead of opening another', async () => {
    mockConnect();
    const account = freshYahoo();
    query.mockReset();
    query.mockResolvedValue({ rows: [account] });

    const first = await acquirePooledClient(account);
    expect(ImapFlow).toHaveBeenCalledTimes(1);

    const second = acquirePooledClient(account);
    await new Promise(r => setTimeout(r, 60));
    expect(ImapFlow).toHaveBeenCalledTimes(1); // clamp held: no second login attempted

    releasePooledClient(account, first);
    expect(await second).toBe(first);          // the waiter got the same session
  });

  it('pool: a non-Yahoo provider still grows to a second connection', async () => {
    mockConnect();
    const account = { ...freshYahoo(), imap_host: 'imap.example.com' };
    query.mockReset();
    query.mockResolvedValue({ rows: [account] });
    await acquirePooledClient(account);
    await acquirePooledClient(account);
    expect(ImapFlow).toHaveBeenCalledTimes(2);
  });

  it('backfill: skips the run while the secondary backoff is armed', async () => {
    const mgr = new ImapManager({ clients: new Set() });
    const account = freshYahoo();
    mgr._secondaryCooldown.set(account.id, { until: Date.now() + 30000, failures: 1 });
    query.mockReset();

    await mgr.backfillMessages(account, 'INBOX');

    expect(query).not.toHaveBeenCalled();               // never reached openBfClient
    expect(mgr.backfillRunning.size).toBe(0);           // and left no stuck guard behind
  });

  it('backfill: a refusal reaching its catch arms the backoff, so the folder walk stops paying per folder', async () => {
    const mgr = new ImapManager({ clients: new Set() });
    const account = freshYahoo();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    query.mockReset();
    query.mockRejectedValue(refusal());

    await mgr.backfillMessages(account, 'INBOX');
    expect(mgr._secondaryCooldown.has(account.id)).toBe(true);

    // The next folder in the walk now hits the entry guard instead of logging in.
    query.mockReset();
    await mgr.backfillMessages(account, 'Sent');
    expect(query).not.toHaveBeenCalled();
  });

  it('backfill: an ordinary error does NOT arm the backoff', async () => {
    const mgr = new ImapManager({ clients: new Set() });
    const account = freshYahoo();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    query.mockReset();
    // Wording chosen to not match isConnectionRefusal (an earlier draft said 'temporarily
    // down', which the classifier counts as a refusal: the test was testing itself).
    query.mockRejectedValue(new Error('database is unreachable'));
    await mgr.backfillMessages(account, 'INBOX');
    expect(mgr._secondaryCooldown.has(account.id)).toBe(false);
  });

  it('body fetch: fails fast with a typed error while refused and no idle session exists', async () => {
    mockConnect();
    const mgr = new ImapManager({ clients: new Set() });
    const account = freshYahoo();
    mgr._secondaryCooldown.set(account.id, { until: Date.now() + 30000, failures: 1 });

    await expect(mgr.fetchMessageBody(account, 42, 'INBOX')).rejects.toMatchObject({ providerRefusing: true });
    expect(ImapFlow).not.toHaveBeenCalled();            // no doomed login, no fresh-login retry
  });

  it('body fetch: the gate error wording can never re-arm the backoff it reports', () => {
    expect(isConnectionRefusal('Mail server is limiting connections for this account')).toBe(false);
  });

  it('body fetch: proceeds normally when no backoff is armed', async () => {
    mockConnect();
    const mgr = new ImapManager({ clients: new Set() });
    const account = freshYahoo();
    query.mockReset();
    query.mockResolvedValue({ rows: [account] });
    // The fake transport has no mailboxOpen, so the fetch fails PAST the gate. What this
    // pins is only that the gate let it through: the failure is not the typed gate error,
    // and a login attempt was actually made.
    const err = await mgr.fetchMessageBody(account, 42, 'INBOX').catch(e => e);
    expect(err.providerRefusing).not.toBe(true);
    expect(ImapFlow).toHaveBeenCalled();
  });

  it('hasIdlePooledClient: reports a free usable client and nothing else', () => {
    const a = {}; const b = {};
    const pools = new Map([['acct', { clients: [a, b], inUse: new Set([a]), waiters: [], pending: 0 }]]);
    expect(hasIdlePooledClient(pools, 'acct')).toBe(true);        // b is free
    pools.get('acct').inUse.add(b);
    expect(hasIdlePooledClient(pools, 'acct')).toBe(false);       // all busy
    expect(hasIdlePooledClient(pools, 'other')).toBe(false);      // no pool at all
    const broken = { usable: false };
    pools.set('acct2', { clients: [broken], inUse: new Set(), waiters: [], pending: 0 });
    expect(hasIdlePooledClient(pools, 'acct2')).toBe(false);      // dead transport is not idle
  });
});

// ── The gate's bypass and retry, driven end to end (review of d3597f5) ───────────────────
//
// The review found the real hole above the acquire race: the entry gate could admit a call
// to reuse an idle pooled session, and the transient-failure retry then opened a fresh
// LOGIN anyway, while the backoff was armed. It also noted hasIdlePooledClient was only
// unit-tested in isolation. These drive fetchMessageBody through the REAL pool.
describe('fetchMessageBody under an armed backoff (#474)', () => {
  let seq = 500;
  function arrange() {
    const account = { id: `acct-gate-${++seq}`, user_id: 'u1', imap_host: 'imap.mail.yahoo.com', email_address: 'y@example.test', auth_user: 'y', auth_pass: 'enc' };
    ImapFlow.mockImplementation(function () {
      const client = new EventEmitter();
      client.usable = true;
      client.connect = vi.fn(() => Promise.resolve());
      client.logout = vi.fn(() => Promise.resolve());
      client.close = vi.fn();
      client.noop = vi.fn(() => Promise.resolve());
      // ECONNRESET is in fetchMessageBody's isTransient list, so the failure genuinely
      // reaches the retry decision. (A first draft used 'Socket timeout', which is NOT
      // transient there: the no-retry test then passed without exercising the guard.)
      client.getMailboxLock = vi.fn(() => Promise.reject(new Error('read ECONNRESET')));
      return client;
    });
    getConnectionPolicy.mockResolvedValue({ allowPrivateHosts: true, allowInsecureTls: true });
    resolveForConnection.mockResolvedValue({ host: '127.0.0.1', addresses: ['127.0.0.1'], servername: null });
    query.mockReset();
    query.mockResolvedValue({ rows: [account] });
    ImapFlow.mockClear();
    const mgr = new ImapManager({ clients: new Set() });
    return { mgr, account };
  }
  afterEach(() => { vi.restoreAllMocks(); });

  it('admits a blocked call over an IDLE pooled session (the bypass the gate exists for)', async () => {
    const { mgr, account } = arrange();
    releasePooledClient(account, await acquirePooledClient(account)); // pool now holds 1 idle
    expect(ImapFlow).toHaveBeenCalledTimes(1);
    mgr._secondaryCooldown.set(account.id, { until: Date.now() + 30000, failures: 1 });

    const err = await mgr.fetchMessageBody(account, 42, 'INBOX').catch(e => e);

    expect(err.providerRefusing).not.toBe(true);   // gate admitted it
    expect(err.message).toMatch(/ECONNRESET/);     // it really ran over the pooled session
    expect(ImapFlow).toHaveBeenCalledTimes(1);     // and opened NO new login, retry included
  });

  it('retries over a fresh LOGIN only when no backoff is armed', async () => {
    const { mgr, account } = arrange();
    releasePooledClient(account, await acquirePooledClient(account));
    expect(ImapFlow).toHaveBeenCalledTimes(1);

    const err = await mgr.fetchMessageBody(account, 42, 'INBOX').catch(e => e);

    expect(err.message).toMatch(/ECONNRESET/);
    expect(ImapFlow).toHaveBeenCalledTimes(2);     // pooled attempt + the fresh-login retry
  });

  it('keeps the poolExhausted flag through the error wrap, so the busy 503 can fire', async () => {
    const { mgr, account } = arrange();
    ImapFlow.mockImplementation(function () {
      const client = new EventEmitter();
      client.usable = true;
      client.close = vi.fn();
      client.logout = vi.fn(() => Promise.resolve());
      client.connect = vi.fn(() => Promise.reject(Object.assign(new Error('IMAP connections busy, please retry'), { poolExhausted: true })));
      return client;
    });
    const err = await mgr.fetchMessageBody(account, 42, 'INBOX').catch(e => e);
    expect(err.poolExhausted).toBe(true);
  });
});

// ── Inline images embedded by fetchMessageBody ───────────────────────────────────────────
//
// cid: references become data: URIs built from the sender's MIME type and base64 text.
// Inserted as a replacement string, a $' or $& in that text was expanded at every reference;
// a pass per image rewrote cid: text inside the images already inserted; and every reference
// to one large part got its own full copy. Each let a small message inflate its body to
// hundreds of MB. These drive the real fetchMessageBody against a scripted client.
describe('fetchMessageBody inline images', () => {
  let seq = 900;
  function arrange(images, parts) {
    const account = { id: `acct-cid-${++seq}`, user_id: 'u1', imap_host: 'imap.mail.yahoo.com', email_address: 'y@example.test', auth_user: 'y', auth_pass: 'enc' };
    const structure = {
      type: 'multipart/related',
      childNodes: [{ part: '1', type: 'text/html', encoding: '7bit', parameters: { charset: 'utf-8' } }, ...images],
    };
    ImapFlow.mockImplementation(function () {
      const client = new EventEmitter();
      client.usable = true;
      client.connect = vi.fn(() => Promise.resolve());
      client.logout = vi.fn(() => Promise.resolve());
      client.close = vi.fn();
      client.noop = vi.fn(() => Promise.resolve());
      client.getMailboxLock = vi.fn(() => Promise.resolve({ release: vi.fn() }));
      client.fetch = vi.fn(async function* (_range, q) {
        const bodyParts = new Map((q.bodyParts || []).filter(p => p in parts).map(p => [p, Buffer.from(parts[p])]));
        yield { ...(q.bodyStructure ? { bodyStructure: structure } : {}), bodyParts };
      });
      return client;
    });
    getConnectionPolicy.mockResolvedValue({ allowPrivateHosts: true, allowInsecureTls: true });
    resolveForConnection.mockResolvedValue({ host: '127.0.0.1', addresses: ['127.0.0.1'], servername: null });
    query.mockReset();
    query.mockResolvedValue({ rows: [account] });
    return { mgr: new ImapManager({ clients: new Set() }), account };
  }
  const image = (part, cid, type = 'image/png') => ({ part, type, encoding: 'base64', id: `<${cid}>` });
  afterEach(() => { vi.restoreAllMocks(); });

  it('embeds bracketed, upper-case and CSS references to an inline image', async () => {
    const outlook = 'image001.png@01DA1B2C.3D4E5F60';
    const symbols = 'logo+v2.$[1]{2}^*?|x@a.b';
    const { mgr, account } = arrange([image('2', outlook), image('3', symbols)], {
      1: `<img src="cid:${outlook}"><img src="CID:<${outlook.toUpperCase()}>">`
        + `<td style="background:url(&quot;cid:${symbols}&quot;)"></td><div style="background:url('cid:${symbols}')"></div><div style="background:url(cid:${symbols}) no-repeat"></div>`,
      2: 'iVBO\r\nRw==',
      3: 'QkJC',
    });
    const { html } = await mgr.fetchMessageBody(account, 42, 'INBOX');
    const a = 'data:image/png;base64,iVBORw==';
    const b = 'data:image/png;base64,QkJC';
    expect(html).toBe(`<img src="${a}"><img src="${a}">`
      + `<td style="background:url(&quot;${b}&quot;)"></td><div style="background:url('${b}')"></div><div style="background:url(${b}) no-repeat"></div>`);
  });

  it('uses the first usable image when parts share a Content-ID', async () => {
    const { mgr, account } = arrange([image('2', 'd'), image('3', 'D'), image('4', 'd', 'image/gif')], {
      1: '<img src="cid:d">', 2: '<html><body>not an image</body></html>', 3: 'QUFB', 4: 'QkJC',
    });
    const { html } = await mgr.fetchMessageBody(account, 42, 'INBOX');
    expect(html).toBe('<img src="data:image/png;base64,QUFB">');
  });

  it("does not expand $ patterns from the sender's MIME type or base64 text", async () => {
    const { mgr, account } = arrange([image('2', 'a', "image/$'")], { 1: '<img src="cid:a"><p>tail</p>', 2: 'QUFB$&' });
    const { html } = await mgr.fetchMessageBody(account, 42, 'INBOX');
    expect(html.match(/<p>tail<\/p>/g)).toHaveLength(1);
    expect(html).toContain(';base64,QUFB$&"><p>tail</p>');
  });

  it('leaves cid: text inside an embedded image alone', async () => {
    const { mgr, account } = arrange([image('2', 'a'), image('3', 'b')], { 1: '<img src="cid:a"><img src="cid:b">', 2: 'cid:b', 3: 'QkJC' });
    const { html } = await mgr.fetchMessageBody(account, 42, 'INBOX');
    expect(html).toBe('<img src="data:image/png;base64,cid:b"><img src="data:image/png;base64,QkJC">');
  });

  it('gives a reference the image its Content-ID names when another Content-ID is a prefix of it', async () => {
    const { mgr, account } = arrange([image('2', 'x'), image('3', 'xx'), image('4', 'xxx')], {
      1: '<img src="cid:xxx"><img src="cid:xx"><img src="cid:x">', 2: 'QUFB', 3: 'QkJC', 4: 'Q0ND',
    });
    const { html } = await mgr.fetchMessageBody(account, 42, 'INBOX');
    expect(html).toBe('<img src="data:image/png;base64,Q0ND"><img src="data:image/png;base64,QkJC"><img src="data:image/png;base64,QUFB">');
  });

  it('embeds each image at its first reference and repeats only within the budget', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const a64 = 'QUFB'.repeat(Math.ceil(INLINE_IMAGE_REPEAT_BUDGET / 16));
    const b64 = 'QkJC'.repeat(Math.ceil(INLINE_IMAGE_REPEAT_BUDGET / 8));
    const { mgr, account } = arrange([image('2', 'a'), image('3', 'b')], {
      1: '<img src="cid:a">'.repeat(10) + '<img src="cid:b">'.repeat(2), 2: a64, 3: b64,
    });
    const { html } = await mgr.fetchMessageBody(account, 42, 'INBOX');
    const count = (s) => html.split(s).length - 1;
    const a = `data:image/png;base64,${a64}`;
    const b = `data:image/png;base64,${b64}`;
    const aEmbedded = 1 + Math.floor(INLINE_IMAGE_REPEAT_BUDGET / a.length);
    expect(aEmbedded).toBeLessThan(10);
    expect(count(`<img src="${a}">`)).toBe(aEmbedded);
    expect(count('<img src="cid:a">')).toBe(10 - aEmbedded);
    // b no longer fits what is left of the budget, but its first reference is still embedded.
    expect(b.length).toBeGreaterThan(INLINE_IMAGE_REPEAT_BUDGET - (aEmbedded - 1) * a.length);
    expect(count(`<img src="${b}">`)).toBe(1);
    expect(count('<img src="cid:b">')).toBe(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(new RegExp(`left ${10 - aEmbedded + 1} repeated inline image`));
  });
});

// ── CONDSTORE-less full sync splits cached UIDs from new ones (#495) ───────────────────
//
// A server without CONDSTORE never seeds a modseq baseline, so planModseqSync returns
// 'full' on EVERY tick, permanently — the "seed once, go delta" comment never comes true
// for Outlook / Exmail. The full branch used to run the full-metadata fetch and the
// unconditional upsert for the newest `limit` messages each time: measured by the #495
// reporter at ~3 row rewrites and 5.4 WAL fsyncs per second on an idle 12-account
// instance (~7 GiB/day of disk writes for a 68 MB database), plus one full-table
// thread-propagation scan per reply, and the same metadata re-downloaded from the IMAP
// server every 60s. Now a cheap uid+flags pass partitions the range: cached rows go
// through _applyFlagUpdates (writes only actual flag changes, same as the delta branch),
// and only unknown UIDs pay the full fetch and upsert.
//
// These drive the REAL syncMessages against a scripted client and a SQL-shape query
// dispatcher, so what is under test is the branch's wiring, not a helper.
describe('CONDSTORE-less full sync (#495)', () => {
  const account = { id: 'acct-495', user_id: 'u1', imap_host: 'imap.example.com', email_address: 'a@example.com', name: 'A' };

  // serverMsgs: [{uid, seen}] visible in the mailbox. cachedUids: what the DB already has.
  // uidPhaseYields: what the `${maxKnownUid + 1}:*` fetch returns — per RFC 3501 a server
  // echoes its highest message even when n exceeds it.
  function arrange({ serverMsgs, cachedUids, maxKnownUid, storedValidity = '7', uidPhaseYields = [] }) {
    const calls = { upserts: [], fullFetches: [], cheapFetches: [], uidPhase: [], cachedSelects: [] };
    query.mockReset();
    query.mockImplementation(async (sql, params) => {
      if (sql.includes('SELECT uid_validity, highest_modseq')) {
        return { rows: [{ uid_validity: storedValidity, highest_modseq: null }] };
      }
      if (sql.includes('COALESCE(MAX(uid), 0)')) return { rows: [{ max_uid: maxKnownUid }] };
      if (sql.includes('COUNT(*) FILTER')) return { rows: [{ n: 0 }] };
      if (sql.includes('AND uid = ANY')) {
        calls.cachedSelects.push(params[2]);
        return { rows: cachedUids.filter(u => params[2].includes(u)).map(u => ({ uid: u })) };
      }
      if (sql.includes('unnest($1::bigint[])')) return { rows: [], rowCount: 0 };
      if (sql.includes('ON CONFLICT (account_id, uid, folder)')) {
        calls.upserts.push(params[1]); // $2 = uid
        return { rows: [{ id: `row-${params[1]}`, is_new: true }] };
      }
      return { rows: [], rowCount: 0 };
    });
    parseMessage.mockImplementation(async msg => ({
      uid: msg.uid, messageId: `<m${msg.uid}@x>`, subject: 's', fromEmail: 'f@x', fromName: 'F',
      to: [], cc: [], replyTo: [], date: new Date('2026-09-01'), isRead: true, isStarred: false,
      flags: [], parsedHeaders: {},
    }));
    const flagsFor = seen => new Set(seen ? ['\\Seen'] : []);
    const client = {
      noop: vi.fn(async () => true),
      getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }),
      mailbox: { exists: serverMsgs.length, uidValidity: 7n, highestModseq: null },
      fetch: vi.fn(function (range, q, opts) {
        return (async function* () {
          if (opts?.uid && typeof range === 'string' && range.endsWith(':*')) {
            calls.uidPhase.push(range);
            for (const m of uidPhaseYields) yield { uid: m.uid, flags: flagsFor(m.seen) };
            return;
          }
          if (q?.envelope) {
            calls.fullFetches.push({ range, uid: !!opts?.uid });
            const wanted = opts?.uid
              ? String(range).split(',').map(Number)
              : serverMsgs.map(m => m.uid); // sequence range: the whole scripted window
            for (const m of serverMsgs.filter(m => wanted.includes(m.uid))) {
              yield { uid: m.uid, flags: flagsFor(m.seen) };
            }
            return;
          }
          calls.cheapFetches.push(range);
          for (const m of serverMsgs) yield { uid: m.uid, flags: flagsFor(m.seen) };
        })();
      }),
    };
    const mgr = new ImapManager({ clients: new Set() });
    mgr.backfillMessages = vi.fn().mockResolvedValue(); // post-UIDVALIDITY reindex is not under test
    vi.spyOn(mgr, 'broadcast').mockImplementation(() => {});
    const applied = vi.spyOn(mgr, '_applyFlagUpdates');
    return { mgr, client, calls, applied };
  }
  afterEach(() => { vi.restoreAllMocks(); });

  it('steady state: all UIDs cached — no metadata fetch, no upsert, flags via the bulk path', async () => {
    const serverMsgs = [{ uid: 10, seen: true }, { uid: 20, seen: true }, { uid: 30, seen: false }];
    const { mgr, client, calls, applied } = arrange({ serverMsgs, cachedUids: [10, 20, 30], maxKnownUid: 30 });

    await mgr.syncMessages(account, client, 'Work', 20, false);

    expect(calls.cheapFetches).toEqual(['1:*']);          // one uid+flags pass over the window
    expect(calls.fullFetches).toEqual([]);                // NOT one full-metadata download per tick
    expect(calls.upserts).toEqual([]);                    // and no row rewrites
    expect(applied).toHaveBeenCalledTimes(1);             // flags rode the delta branch's bulk path,
    expect(applied.mock.calls[0][2].map(f => f.uid)).toEqual([10, 20, 30]); // which writes only changes
  });

  it('a hole in the window: only the unknown UID pays the full fetch and upsert', async () => {
    const serverMsgs = [{ uid: 10, seen: true }, { uid: 20, seen: true }, { uid: 30, seen: true }];
    const { mgr, client, calls, applied } = arrange({ serverMsgs, cachedUids: [10, 30], maxKnownUid: 30 });

    await mgr.syncMessages(account, client, 'Work', 20, false);

    expect(calls.fullFetches).toEqual([{ range: '20', uid: true }]); // fetched BY UID, alone
    expect(calls.upserts).toEqual([20]);
    expect(applied.mock.calls[0][2].map(f => f.uid)).toEqual([10, 30]); // cached rows stayed on flags
  });

  it('UIDVALIDITY change: every cached identity is void, so everything reprocesses in full', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const serverMsgs = [{ uid: 10, seen: true }, { uid: 20, seen: true }];
    const { mgr, client, calls } = arrange({
      serverMsgs, cachedUids: [10, 20], maxKnownUid: 20, storedValidity: '5', // server says 7
    });

    await mgr.syncMessages(account, client, 'Work', 20, false);

    expect(calls.cachedSelects).toEqual([]);            // the split trusts (folder, uid) identity — unusable here
    expect(calls.fullFetches).toEqual([{ range: '1:*', uid: false }]);
    expect(calls.upserts).toEqual([10, 20]);
  });

  it('a cached flag change nudges readers, since the row rewrite that used to signal it is gone', async () => {
    const serverMsgs = [{ uid: 10, seen: false }];
    const { mgr, client, applied } = arrange({ serverMsgs, cachedUids: [10], maxKnownUid: 10 });
    applied.mockResolvedValue(1); // one row's flags genuinely changed

    await mgr.syncMessages(account, client, 'Work', 20, false);

    expect(mgr.broadcast).toHaveBeenCalledWith({ type: 'flags_synced', accountId: account.id }, account.user_id);
  });

  it('the n:* quirk echo of the newest message is skipped, not re-upserted every tick', async () => {
    // RFC 3501: `${maxKnownUid + 1}:*` still returns the highest message when nothing is
    // above the watermark. The #495 reporter measured this echo as the entire residue left
    // after the beta — one row rewrite per folder per tick, Gmail and Outlook alike. The
    // staleness probe has guarded this quirk since it was written; the UID phase now does too.
    const serverMsgs = [{ uid: 30, seen: true }];
    const { mgr, client, calls } = arrange({
      serverMsgs, cachedUids: [30], maxKnownUid: 30, uidPhaseYields: [{ uid: 30, seen: true }],
    });

    await mgr.syncMessages(account, client, 'Work', 20, false);

    expect(calls.uidPhase).toEqual(['31:*']); // the phase ran and the server echoed uid 30
    expect(calls.upserts).toEqual([]);        // and the echo was filtered, not rewritten
  });

  it('genuinely new mail above the watermark still comes through the UID phase', async () => {
    // The companion boundary: an over-eager filter that also swallowed uid > maxKnownUid
    // would silently break new-mail delivery for every account.
    const serverMsgs = [{ uid: 30, seen: true }, { uid: 31, seen: true }];
    const { mgr, client, calls } = arrange({
      serverMsgs, cachedUids: [30, 31], maxKnownUid: 30, uidPhaseYields: [{ uid: 31, seen: true }],
    });

    await mgr.syncMessages(account, client, 'Work', 20, false);

    expect(calls.upserts).toEqual([31]);
  });
});

// ── Secondary work rides the pool for session-limited providers (#474 round 5) ─────────
//
// v3.5.7's steady state, measured by a reporter with the browser tab closed: refusals
// never converge to zero — 15/hr staleness probe (fresh login, no gate at all), 6/hr
// folder status (gated, but retrying at the ladder cap forever), 5/hr reconcile (pool
// grow, ungated) — every one "[LIMIT] AUTHENTICATE Rate limit hit.", i.e. Yahoo limits
// the LOGIN ATTEMPT itself, so pacing fresh logins better cannot converge; not opening
// them can. Folder status and the staleness probe now reuse the session the pool already
// holds (the way flag writes ride IDLE), and the grow — the one remaining fresh
// AUTHENTICATE — honors and arms the same ladder every other secondary login does.
// Each test uses its own account id because the pool is module-level.
describe('secondary work over the pool (#474 round 5)', () => {
  let seq = 900;
  function arrange({ connect, host = 'imap.mail.yahoo.com' } = {}) {
    const account = { id: `acct-r5-${++seq}`, user_id: 'u1', imap_host: host, email_address: 'y@example.test', auth_user: 'y', auth_pass: 'enc' };
    ImapFlow.mockImplementation(function () {
      const client = new EventEmitter();
      client.usable = true;
      client.connect = vi.fn(connect || (() => Promise.resolve()));
      client.logout = vi.fn(() => Promise.resolve());
      client.close = vi.fn();
      client.status = vi.fn(() => Promise.resolve({}));
      client.getMailboxLock = vi.fn().mockResolvedValue({ release: vi.fn() });
      client.search = vi.fn().mockResolvedValue([]);
      return client;
    });
    getConnectionPolicy.mockResolvedValue({ allowPrivateHosts: true, allowInsecureTls: true });
    resolveForConnection.mockResolvedValue({ host: '127.0.0.1', addresses: ['127.0.0.1'], servername: null });
    query.mockReset();
    query.mockResolvedValue({ rows: [account] });
    ImapFlow.mockClear();
    const mgr = new ImapManager({ clients: new Set() });
    return { mgr, account };
  }
  afterEach(() => { vi.restoreAllMocks(); });

  it('folder status reuses ONE pooled session across cycles instead of a login per cycle', async () => {
    const { mgr, account } = arrange();
    const seen = [];
    await mgr._withCountClient(account, async c => { seen.push(c); });
    await mgr._withCountClient(account, async c => { seen.push(c); });
    expect(ImapFlow).toHaveBeenCalledTimes(1);    // the second cycle reused the session
    expect(seen[1]).toBe(seen[0]);
    expect(seen[0].close).not.toHaveBeenCalled(); // still pooled, not torn down per cycle
  });

  it('zoho: folder status shares the one pooled session too, no login per cycle', async () => {
    const { mgr, account } = arrange({ host: 'imappro.zoho.com' });
    const seen = [];
    await mgr._withCountClient(account, async c => { seen.push(c); });
    await mgr._withCountClient(account, async c => { seen.push(c); });
    expect(ImapFlow).toHaveBeenCalledTimes(1);
    expect(seen[1]).toBe(seen[0]);
    expect(seen[0].close).not.toHaveBeenCalled();
  });

  // The integrity pass holds the one pooled session; new INBOX mail it takes in runs the inbox
  // rules, whose move asks the pool again. That waited for its own caller until it timed out
  // as busy and the rule was not applied. Now it gets a one-off login.
  it('zoho: work holding the pooled session that asks for another gets a one-off login, not a wait', async () => {
    const { mgr, account } = arrange({ host: 'imappro.zoho.com' });
    let outer;
    let inner;
    const started = Date.now();
    await mgr._withCountClient(account, async c => {
      outer = c;
      await withFreshClient(account, async c2 => { inner = c2; });
    });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(ImapFlow).toHaveBeenCalledTimes(2);
    expect(inner).not.toBe(outer);
    expect(inner.close).toHaveBeenCalled();     // the one-off login is closed at once
    expect(outer.close).not.toHaveBeenCalled(); // the pooled session stays pooled
    // Afterwards the pool is used as before: the next request reuses the pooled session.
    let after;
    await withFreshClient(account, async c => { after = c; });
    expect(after).toBe(outer);
    expect(ImapFlow).toHaveBeenCalledTimes(2);
  });

  it('gmail: a nested request takes the second pooled session while one is free', async () => {
    const { mgr, account } = arrange({ host: 'imap.gmail.com' });
    let outer;
    let inner;
    await mgr._withCountClient(account, async c => {
      outer = c;
      await withFreshClient(account, async c2 => { inner = c2; });
    });
    expect(ImapFlow).toHaveBeenCalledTimes(2);
    expect(inner).not.toBe(outer);
    expect(inner.close).not.toHaveBeenCalled(); // pooled, not a one-off
  });

  it('two separate requests that do not hold the session still queue for the one pooled session', async () => {
    const { account } = arrange({ host: 'imappro.zoho.com' });
    let release;
    const first = withFreshClient(account, () => new Promise(r => { release = r; }));
    await new Promise(r => setTimeout(r, 30));
    let second = null;
    const queued = withFreshClient(account, async c => { second = c; });
    await new Promise(r => setTimeout(r, 60));
    expect(ImapFlow).toHaveBeenCalledTimes(1); // no extra login for unrelated work
    expect(second).toBe(null);
    release();
    await first;
    await queued;
    expect(second).not.toBe(null);
    expect(ImapFlow).toHaveBeenCalledTimes(1);
  });

  it('a reused pooled session does not clear the secondary ladder', async () => {
    // Only an ACCEPTED LOGIN says logins are welcome; reusing a session that already
    // existed says nothing. The clear lives on the pool GROW alone for this provider.
    const { mgr, account } = arrange();
    await mgr._withCountClient(account, async () => {});  // grow: one login, pool seeded
    mgr._secondaryCooldown.set(account.id, { until: Date.now() - 1, failures: 3 });
    await mgr._withCountClient(account, async () => {});  // reuse: no login
    expect(ImapFlow).toHaveBeenCalledTimes(1);
    expect(mgr._secondaryCooldown.get(account.id)?.failures).toBe(3);
  });

  it('while blocked with NO pooled session, folder status fails fast without a login', async () => {
    const { mgr, account } = arrange();
    mgr._secondaryCooldown.set(account.id, { until: Date.now() + 30000, failures: 1 });
    await expect(mgr._withCountClient(account, async () => 'ok')).rejects.toThrow(/cooldown active/i);
    expect(ImapFlow).not.toHaveBeenCalled();
  });

  it('while blocked WITH an idle pooled session, folder status still runs over it', async () => {
    // Same bypass as the flag path: an established session is the one thing a refusing
    // provider keeps serving, and using it is how counts stay fresh through a backoff.
    const { mgr, account } = arrange();
    await mgr._withCountClient(account, async () => {});  // seed the pool
    mgr._secondaryCooldown.set(account.id, { until: Date.now() + 30000, failures: 1 });
    const result = await mgr._withCountClient(account, async () => 'counted');
    expect(result).toBe('counted');
    expect(ImapFlow).toHaveBeenCalledTimes(1);                 // no new login while blocked
    expect(mgr._secondaryCooldown.has(account.id)).toBe(true); // and reuse cleared nothing
  });

  it('a pool grow while the backoff is armed fails fast, typed, with no AUTHENTICATE', async () => {
    const { mgr, account } = arrange();
    mgr._secondaryCooldown.set(account.id, { until: Date.now() + 30000, failures: 1 });
    const err = await acquirePooledClient(account).catch(e => e);
    expect(err.providerRefusing).toBe(true);
    expect(ImapFlow).not.toHaveBeenCalled();
  });

  it('a refused grow arms the secondary ladder and marks the error against double counting', async () => {
    const { mgr, account } = arrange({
      connect: () => Promise.reject(Object.assign(new Error('Command failed'), {
        responseText: 'AUTHENTICATE Rate limit hit.', serverResponseCode: 'LIMIT',
      })),
    });
    const err = await acquirePooledClient(account).catch(e => e);
    expect(mgr._secondaryCooldown.get(account.id)?.failures).toBe(1);
    expect(mgr._connectCooldown.has(account.id)).toBe(false); // never the live-sync ladder
    expect(err.secondaryBackoffArmed).toBe(true);             // prefetch must not re-arm it
  });

  it('an ACCEPTED grow login clears a standing failure count', async () => {
    const { mgr, account } = arrange();
    mgr._secondaryCooldown.set(account.id, { until: Date.now() - 1, failures: 4 });
    releasePooledClient(account, await acquirePooledClient(account));
    expect(mgr._secondaryCooldown.has(account.id)).toBe(false);
  });

  it('a deferred integrity flag scan closes the pooled session instead of returning it busy', async () => {
    // Review of round 5 (blocker): the deferred branch abandons its FETCH by resolving a
    // sentinel, not by cancelling, and then returns normally. On the fresh path the
    // caller's finally destroyed the transport; on the pool path the callback used to
    // hand the account's ONLY session back as "idle" with the FETCH still in flight, so
    // a body click or the staleness probe could acquire it and issue commands against a
    // busy connection. The pass must close the client when it defers.
    vi.useFakeTimers();
    try {
      const { mgr, account } = arrange();
      ImapFlow.mockImplementation(function () {
        const client = new EventEmitter();
        client.usable = true;
        client.connect = vi.fn(() => Promise.resolve());
        client.logout = vi.fn(() => Promise.resolve());
        client.close = vi.fn(() => { client.usable = false; client.emit('close'); });
        client.mailbox = { exists: 5, uidValidity: 1, uidNext: 6 };
        client.capabilities = new Map(); // no CONDSTORE → the 'full' plan, whose FETCH hangs
        client.getMailboxLock = vi.fn().mockResolvedValue({ release: vi.fn() });
        client.fetch = vi.fn(() => (async function* () { yield await new Promise(() => {}); })()); // hangs at the await; the yield satisfies require-yield and is unreachable
        return client;
      });
      ImapFlow.mockClear();
      mgr.syncMessages = vi.fn().mockResolvedValue({});

      const run = mgr._refreshObservedFolder(account, 'INBOX', { uidValidity: 1 });
      await vi.advanceTimersByTimeAsync(20000); // FLAG_SCAN_TIMEOUT_MS: the scan defers
      const complete = await run;

      expect(complete).toBe(false);                 // nothing was claimed verified
      const pooled = ImapFlow.mock.results[0].value;
      expect(pooled.close).toHaveBeenCalled();      // and the busy session did not go back idle
      // The pool self-healed: the next acquire grows a NEW session.
      const next = await acquirePooledClient(account);
      expect(next).not.toBe(pooled);
      expect(ImapFlow).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it('spam sync skips the cycle while blocked with no pooled session, without a gate error', async () => {
    // The beta reporter's 7-hour table flagged exactly one line: spam sync hitting the
    // grow gate mid-cooldown. That fail-fast costs zero logins, but its wording reads
    // like a Yahoo refusal in the log — so it now skips quietly, like reconcile.
    const { mgr, account } = arrange();
    mgr._secondaryCooldown.set(account.id, { until: Date.now() + 30000, failures: 1 });
    query.mockClear();
    await mgr._syncSpamFolder(account);
    expect(query).not.toHaveBeenCalled();
    expect(ImapFlow).not.toHaveBeenCalled();
  });

  it('reconcile skips the cycle while blocked with no pooled session, without touching the DB', async () => {
    const { mgr, account } = arrange();
    mgr._secondaryCooldown.set(account.id, { until: Date.now() + 30000, failures: 1 });
    query.mockClear();
    await mgr.reconcileDeletes(account);
    expect(query).not.toHaveBeenCalled();
    expect(ImapFlow).not.toHaveBeenCalled();
  });
});

// ── Staleness probe discipline (#474 round 5) ──────────────────────────────────────────
//
// Drives the REAL probe cycle the way 'staleness probe connection recovery' does. The
// probe was the one secondary consumer with no gate and no ladder: against a
// login-rate-limited provider it paid a refused AUTHENTICATE every 3 minutes (15/hr in
// the reporter's count) and recorded only a warning.
describe('staleness probe discipline (#474 round 5)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    getConnectionPolicy.mockResolvedValue({ allowPrivateHosts: true, allowInsecureTls: true });
    resolveForConnection.mockResolvedValue({ host: '127.0.0.1', addresses: ['127.0.0.1'], servername: null });
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  function arrangeCycle(acct) {
    const interval = vi.spyOn(globalThis, 'setInterval');
    const mgr = new ImapManager(null);
    const cycle = interval.mock.calls.find(([, ms]) => ms === 180000)[0];
    vi.clearAllTimers();
    mgr.connections.set(acct.id, { close: vi.fn() });
    query.mockImplementation(async sql => ({ rows: sql.includes('MAX(uid)') ? [{ maxuid: 100 }] : [acct] }));
    return { mgr, cycle };
  }

  it('skips a secondaryOverPool cycle while blocked with no pooled session to reuse', async () => {
    // A probe here could only trigger a grow the gate will refuse. Scoped to
    // secondaryOverPool: the skip must not exist anywhere else (next test).
    const acct = { id: 'probe-gated', user_id: 'u1', imap_host: 'imap.mail.yahoo.com', imap_tls: true, auth_user: 'y', auth_pass: 'enc' };
    const { mgr, cycle } = arrangeCycle(acct);
    mgr._secondaryCooldown.set(acct.id, { until: Date.now() + 60000, failures: 2 });
    ImapFlow.mockClear();
    await cycle();
    expect(ImapFlow).not.toHaveBeenCalled();
  });

  it('keeps probing other providers while blocked — the deaf-IDLE check is never suppressed there', async () => {
    // Review of round 5: an earlier draft skipped the cycle for EVERY provider while the
    // secondary ladder was armed, which let an unrelated grow or folder-status refusal
    // suppress staleness recovery for up to the ladder cap on providers with no session
    // problem at all (PurelyMail is the one this check was built for). Non-overPool
    // providers keep the round-4 behavior exactly: fresh login every cycle, ladder
    // untouched by the probe.
    const acct = { id: 'probe-ungated', user_id: 'u1', imap_host: 'imap.example.com', imap_tls: true };
    const { mgr, cycle } = arrangeCycle(acct);
    mgr._secondaryCooldown.set(acct.id, { until: Date.now() + 60000, failures: 2 });
    ImapFlow.mockImplementation(function () {
      const client = new EventEmitter();
      client.connect = vi.fn(() => Promise.resolve());
      client.close = vi.fn();
      client.getMailboxLock = vi.fn().mockResolvedValue({ release: vi.fn() });
      client.search = vi.fn().mockResolvedValue([]);
      return client;
    });
    ImapFlow.mockClear();
    await cycle();
    expect(ImapFlow).toHaveBeenCalledTimes(1);                        // the probe ran
    expect(mgr._secondaryCooldown.get(acct.id)?.failures).toBe(2);    // and touched no ladder
  });

  it('a timed-out pooled probe closes the shared session instead of returning it idle', async () => {
    // Review of round 5 (should-fix): raceTimeout does not cancel. A hung SEARCH on the
    // one Yahoo session used to go back to the pool as "idle" with the command still in
    // flight, so a body click queued behind it could hit poolExhausted on a healthy
    // account. The probe must enforce the same invariant the fresh path's finally does:
    // a session with an abandoned command in flight gets closed, and the pool self-heals.
    const acct = { id: 'probe-hung', user_id: 'u1', imap_host: 'imap.mail.yahoo.com', imap_tls: true, auth_user: 'y', auth_pass: 'enc' };
    const { cycle } = arrangeCycle(acct);
    ImapFlow.mockImplementation(function () {
      const client = new EventEmitter();
      client.usable = true;
      client.connect = vi.fn(() => Promise.resolve());
      client.logout = vi.fn(() => Promise.resolve());
      client.close = vi.fn(() => { client.usable = false; client.emit('close'); });
      client.getMailboxLock = vi.fn(() => new Promise(() => {})); // hangs forever
      client.search = vi.fn().mockResolvedValue([]);
      return client;
    });
    ImapFlow.mockClear();
    releasePooledClient(acct, await acquirePooledClient(acct)); // seed the one pooled session
    const pooled = ImapFlow.mock.results[0].value;

    const run = cycle();
    await vi.advanceTimersByTimeAsync(25000); // the probe's command deadline
    await run;

    expect(pooled.close).toHaveBeenCalled();     // not returned idle with a command in flight
    // The pool self-healed: the next acquire grows a NEW session rather than reusing it.
    const next = await acquirePooledClient(acct);
    expect(next).not.toBe(pooled);
    expect(ImapFlow).toHaveBeenCalledTimes(2);
  });

  it('probes a secondaryOverPool provider over the pooled session: no fresh login', async () => {
    const acct = { id: 'probe-pooled', user_id: 'u1', imap_host: 'imap.mail.yahoo.com', imap_tls: true, auth_user: 'y', auth_pass: 'enc' };
    const { cycle } = arrangeCycle(acct);
    ImapFlow.mockImplementation(function () {
      const client = new EventEmitter();
      client.usable = true;
      client.connect = vi.fn(() => Promise.resolve());
      client.logout = vi.fn(() => Promise.resolve());
      client.close = vi.fn();
      client.getMailboxLock = vi.fn().mockResolvedValue({ release: vi.fn() });
      client.search = vi.fn().mockResolvedValue([]);
      return client;
    });
    ImapFlow.mockClear();
    // Seed the pool with the one Yahoo session, as a body fetch would have.
    releasePooledClient(acct, await acquirePooledClient(acct));
    expect(ImapFlow).toHaveBeenCalledTimes(1);
    const pooled = ImapFlow.mock.results[0].value;

    await cycle();

    expect(ImapFlow).toHaveBeenCalledTimes(1); // the probe opened NO new login
    expect(pooled.search).toHaveBeenCalledWith({ uid: '101:*' }, { uid: true });
    expect(pooled.close).not.toHaveBeenCalled(); // and left the session pooled
  });
});

// ── reconcileDeletes must not trust a SEARCH result the server contradicts (#472) ──────
//
// Reported on a Strato (Dovecot) account: deleting ONE message in a 15-message INBOX logged
// "Reconcile: removing 15 server-deleted message(s)" and emptied the folder locally, then
// backfill restored the rows and the periodic reconcile purged them again, a ten-minute loop
// the user saw as the mailbox flashing empty. UID SEARCH ALL had returned an empty array for
// a folder the server had just reported as non-empty at SELECT. reconcileDeletes guarded
// against search() returning false/undefined, but an empty ARRAY is iterable and was taken
// as authoritative. The integrity pass already refuses a SEARCH result whose size disagrees
// with mailbox.exists; this brings reconcile in line with it.
//
// Drives the real reconcileDeletes through the real pool: ImapFlow is mocked at module
// level, so connectImapClient hands back our fake. Each test uses its own account id
// because the pool is module-level and would otherwise reuse a previous test's fake client.
describe('reconcileDeletes — SEARCH result vs mailbox.exists (#472)', () => {
  let seq = 0;
  function arrange({ exists, searchResult, dbUids }) {
    const account = { id: `acct-472-${++seq}`, user_id: 'u1', imap_host: 'imap.strato.de', email_address: 'x@example.test' };
    const mgr = new ImapManager({ clients: new Set() });
    vi.spyOn(mgr, '_isMoveUidGuarded').mockReturnValue(false);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    ImapFlow.mockImplementation(function () {
      const client = new EventEmitter();
      client.usable = true;
      client.connect = vi.fn(() => Promise.resolve());
      client.logout = vi.fn(() => Promise.resolve());
      client.close = vi.fn();
      client.noop = vi.fn(() => Promise.resolve());
      client.getMailboxLock = vi.fn(async (path) => {
        client.mailbox = { path, exists };
        return { release: vi.fn() };
      });
      client.search = vi.fn(async () => searchResult);
      return client;
    });
    getConnectionPolicy.mockResolvedValue({ allowPrivateHosts: true, allowInsecureTls: true });
    resolveForConnection.mockResolvedValue({ host: '127.0.0.1', addresses: ['127.0.0.1'], servername: null });
    query.mockReset();
    query.mockImplementation(async (sql) => {
      if (sql.includes('SELECT DISTINCT m.folder')) return { rows: [{ folder: 'INBOX' }] };
      if (sql.includes('SELECT uid FROM messages')) return { rows: dbUids.map(uid => ({ uid })) };
      return { rows: [], rowCount: 0 };
    });
    return { mgr, account };
  }
  const deletes = () => query.mock.calls.filter(([sql]) => sql.includes('DELETE FROM messages'));
  afterEach(() => { vi.restoreAllMocks(); ImapFlow.mockReset(); });

  it.each([false, true])('reports committed orphan rows after recount (recount fails: %s)', async fails => {
    const { mgr, account } = arrange({ exists: 1, searchResult: [41], dbUids: [41, 42] });
    clearInterval(mgr._folderStatusTimer);
    const order = [];
    const recountError = new Error('count update failed');
    const originalQuery = query.getMockImplementation();
    query.mockImplementation(async (sql, params) => {
      if (sql.includes('DELETE FROM messages')) return { rowCount: 1, rows: [{ thread_key: 'thread-1' }] };
      if (sql.includes('UPDATE folders f')) {
        order.push('recount');
        if (fails) throw recountError;
      }
      return originalQuery(sql, params);
    });
    const hook = vi.spyOn(pluginRegistry, 'runHook').mockImplementation(async name => {
      if (name === 'messageRowsDeleted') order.push('hook');
      return [];
    });
    const deletion = mgr.reconcileDeletes(account);
    if (fails) await expect(deletion).rejects.toBe(recountError);
    else await deletion;
    const [sql, params] = deletes()[0];
    expect(sql).toContain('RETURNING thread_key');
    expect(sql).toContain('synced_at < $4');
    expect(params[2]).toEqual([42]);
    expect(params[3]).toBeInstanceOf(Date);
    expect(order).toEqual(['recount', 'hook']);
    expect(hook).toHaveBeenCalledWith('messageRowsDeleted', { account, folder: 'INBOX', threadKeys: ['thread-1'] });
  });

  it('does NOT purge a folder when SEARCH returns nothing but the server says it is non-empty', async () => {
    // The reported case: 14 still on the server, SEARCH came back empty, 15 rows cached.
    const { mgr, account } = arrange({ exists: 14, searchResult: [], dbUids: [1,2,3,4,5,6,7,8,9,10,11,12,13,14,15] });
    await mgr.reconcileDeletes(account);
    expect(deletes()).toHaveLength(0);
  });

  it('does NOT purge when SEARCH returns fewer UIDs than the server reports', async () => {
    const { mgr, account } = arrange({ exists: 14, searchResult: [1,2,3,4,5,6,7,8,9,10], dbUids: [1,2,3,4,5,6,7,8,9,10,11,12,13,14,15] });
    await mgr.reconcileDeletes(account);
    expect(deletes()).toHaveLength(0);
  });

  it('still removes the genuine orphan when SEARCH and the server agree', async () => {
    const { mgr, account } = arrange({ exists: 14, searchResult: [1,2,3,4,5,6,7,8,9,10,11,12,13,14], dbUids: [1,2,3,4,5,6,7,8,9,10,11,12,13,14,15] });
    await mgr.reconcileDeletes(account);
    const del = deletes();
    expect(del).toHaveLength(1);
    expect(del[0][1][2]).toEqual([15]);
  });

  it('still empties a folder the server itself reports as empty', async () => {
    // exists === 0 and an empty SEARCH agree, so every cached row really is gone. This is
    // why a blanket "never delete all rows of a folder" backstop would be wrong.
    const { mgr, account } = arrange({ exists: 0, searchResult: [], dbUids: [7, 8, 9] });
    await mgr.reconcileDeletes(account);
    const del = deletes();
    expect(del).toHaveLength(1);
    expect(del[0][1][2]).toEqual([7, 8, 9]);
  });
});

// ── setFlag over the persistent IDLE connection (#474 round 4) ───────────────────────────
//
// The reporter's open tab retried one mark-read into a fresh refused LOGIN every few
// seconds, keeping Yahoo's refusal alive. Thunderbird stores flags on the session already
// selected on the folder, costing zero logins; setFlag now does the same for INBOX via the
// persistent client, falling back to the pool only when that cannot serve it.
describe('setFlag routing (#474 round 4)', () => {
  let seq = 900;
  function arrange({ persistent } = {}) {
    const account = { id: `acct-sf-${++seq}`, user_id: 'u1', imap_host: 'imap.mail.yahoo.com', email_address: 'y@example.test', auth_user: 'y', auth_pass: 'enc' };
    const mgr = new ImapManager({ clients: new Set() });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    getConnectionPolicy.mockResolvedValue({ allowPrivateHosts: true, allowInsecureTls: true });
    resolveForConnection.mockResolvedValue({ host: '127.0.0.1', addresses: ['127.0.0.1'], servername: null });
    query.mockReset();
    query.mockResolvedValue({ rows: [account] });
    ImapFlow.mockImplementation(function () {
      const c = new EventEmitter();
      c.usable = true;
      c.connect = vi.fn(() => Promise.resolve());
      c.logout = vi.fn(() => Promise.resolve());
      c.close = vi.fn();
      c.noop = vi.fn(() => Promise.resolve());
      c.getMailboxLock = vi.fn(async () => ({ release: vi.fn() }));
      c.messageFlagsAdd = vi.fn(async () => true);
      c.messageFlagsRemove = vi.fn(async () => true);
      return c;
    });
    ImapFlow.mockClear();
    if (persistent) mgr.connections.set(account.id, persistent);
    return { mgr, account };
  }
  const fakePersistent = (over = {}) => {
    const release = vi.fn();
    return Object.assign({
      usable: true,
      release,
      noop: vi.fn(async () => true),
      getMailboxLock: vi.fn(async () => ({ release })),
      messageFlagsAdd: vi.fn(async () => true),
      messageFlagsRemove: vi.fn(async () => true),
    }, over);
  };
  afterEach(() => { vi.restoreAllMocks(); });

  it('serializes two opposite flag calls so a stale STORE cannot land last', async () => {
    // The review's inversion: call A (\\Seen=true) slow on the persistent session, call B
    // (\\Seen=false) issued right after. Unserialized, A's late STORE could land after B
    // and silently re-read the message. The per-account chain makes B wait for A entirely.
    const order = [];
    let releaseA;
    const persistent = fakePersistent({
      messageFlagsAdd: vi.fn(() => new Promise(res => { releaseA = () => { order.push('A-store'); res(true); }; })),
      messageFlagsRemove: vi.fn(async () => { order.push('B-store'); return true; }),
    });
    const { mgr, account } = arrange({ persistent });

    const a = mgr.setFlag(account, 42, 'INBOX', '\\Seen', true);
    const bDone = vi.fn();
    const bPromise = mgr.setFlag(account, 42, 'INBOX', '\\Seen', false).then(bDone);
    await new Promise(r => setTimeout(r, 80));
    expect(persistent.messageFlagsRemove).not.toHaveBeenCalled(); // B waits for A
    expect(bDone).not.toHaveBeenCalled();
    releaseA();
    await a; await bPromise;
    expect(order).toEqual(['A-store', 'B-store']);                // newest value lands last
  });

  it("passes acquireTimeout so a timed-out waiter leaves the ImapFlow lock queue", async () => {
    const persistent = fakePersistent();
    const { mgr, account } = arrange({ persistent });
    await mgr.setFlag(account, 42, 'INBOX', '\\Seen', true);
    const opts = persistent.getMailboxLock.mock.calls[0]?.[1];
    expect(Number(opts?.acquireTimeout)).toBeGreaterThan(0);
  });

  it('stores an INBOX flag on the persistent session and opens NO other connection', async () => {
    const persistent = fakePersistent();
    const { mgr, account } = arrange({ persistent });

    await mgr.setFlag(account, 42, 'INBOX', '\\Seen', true);

    expect(persistent.messageFlagsAdd).toHaveBeenCalledWith('42', ['\\Seen'], { uid: true });
    expect(persistent.release).toHaveBeenCalled();       // the lock never leaks
    expect(ImapFlow).not.toHaveBeenCalled();             // zero logins, the whole point
  });

  it('refreshes the persistent session before the STORE, so mail it was never told about is found', async () => {
    const order = [];
    const persistent = fakePersistent({
      noop: vi.fn(async () => { order.push('noop'); return true; }),
      messageFlagsAdd: vi.fn(async () => { order.push('store'); return true; }),
    });
    const { mgr, account } = arrange({ persistent });

    await mgr.setFlag(account, 17, 'INBOX', '\\Seen', true);

    expect(order).toEqual(['noop', 'store']);
    expect(ImapFlow).not.toHaveBeenCalled();
  });

  it('a refresh that outlives the deadline does not STORE after the pool path already did', async () => {
    vi.useFakeTimers();
    let finishNoop;
    const persistent = fakePersistent({
      noop: vi.fn(() => new Promise(res => { finishNoop = () => res(true); })),
    });
    const { mgr, account } = arrange({ persistent });

    const call = mgr.setFlag(account, 17, 'INBOX', '\\Seen', true);
    await vi.advanceTimersByTimeAsync(5100);   // persistent attempt deadline
    await call;                                // pool path stored the flag
    expect(ImapFlow).toHaveBeenCalled();

    finishNoop();                              // the slow NOOP finally answers
    await vi.advanceTimersByTimeAsync(1);
    expect(persistent.messageFlagsAdd).not.toHaveBeenCalled();
    expect(persistent.release).toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('falls through to the pool when the persistent session cannot be refreshed', async () => {
    const persistent = fakePersistent({ noop: vi.fn(async () => false) });
    const { mgr, account } = arrange({ persistent });

    await mgr.setFlag(account, 17, 'INBOX', '\\Seen', true);

    expect(persistent.messageFlagsAdd).not.toHaveBeenCalled(); // never STOREs on a stale view
    expect(persistent.release).toHaveBeenCalled();
    expect(ImapFlow).toHaveBeenCalled();                        // pool path took over
  });

  it('falls through to the pool when the persistent store reports not-applied', async () => {
    const persistent = fakePersistent({ messageFlagsAdd: vi.fn(async () => false) });
    const { mgr, account } = arrange({ persistent });

    await mgr.setFlag(account, 42, 'INBOX', '\\Seen', true);

    expect(ImapFlow).toHaveBeenCalled();                 // pool path took over
    expect(persistent.release).toHaveBeenCalled();
  });

  it('skips a persistent session whose transport is already dead (usable === false)', async () => {
    // Queueing a command on a dead ImapFlow transport hangs or throws late; the pool path
    // with its eviction/retry is the right place for that. The health check owns teardown.
    const persistent = fakePersistent({ usable: false });
    const { mgr, account } = arrange({ persistent });

    await mgr.setFlag(account, 42, 'INBOX', '\\Seen', true);

    expect(persistent.getMailboxLock).not.toHaveBeenCalled();
    expect(ImapFlow).toHaveBeenCalled();
  });

  it('does not touch the persistent session for a non-INBOX folder', async () => {
    const persistent = fakePersistent();
    const { mgr, account } = arrange({ persistent });

    await mgr.setFlag(account, 42, 'Snoozed', '\\Seen', false);

    expect(persistent.messageFlagsRemove).not.toHaveBeenCalled();
    expect(ImapFlow).toHaveBeenCalled();
  });

  it('gives up on a hung lock, uses the pool, and still releases the late lock', async () => {
    vi.useFakeTimers();
    let grantLock;
    const release = vi.fn();
    const persistent = fakePersistent({
      release,
      noop: vi.fn(async () => true),
      getMailboxLock: vi.fn(() => new Promise(res => { grantLock = () => res({ release }); })),
    });
    const { mgr, account } = arrange({ persistent });

    const call = mgr.setFlag(account, 42, 'INBOX', '\\Seen', true);
    await vi.advanceTimersByTimeAsync(5100);             // persistent attempt deadline
    await call;                                          // pool path finished the job
    expect(ImapFlow).toHaveBeenCalled();

    grantLock();                                         // the sync finally releases the mailbox
    await vi.advanceTimersByTimeAsync(1);
    expect(release).toHaveBeenCalled();                  // late lock released, nothing stored
    expect(persistent.messageFlagsAdd).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('fails fast and typed when blocked with no persistent session and no idle pool client', async () => {
    const { mgr, account } = arrange();
    mgr._secondaryCooldown.set(account.id, { until: Date.now() + 30000, failures: 1 });

    const t0 = Date.now();
    const err = await mgr.setFlag(account, 42, 'INBOX', '\\Seen', true).catch(e => e);

    expect(err.providerRefusing).toBe(true);
    expect(ImapFlow).not.toHaveBeenCalled();             // no doomed LOGIN, no fresh retry
    expect(Date.now() - t0).toBeLessThan(300);           // no 400ms retry sleep either
  });

  it('while blocked, a usable persistent session still serves the flag', async () => {
    const persistent = fakePersistent();
    const { mgr, account } = arrange({ persistent });
    mgr._secondaryCooldown.set(account.id, { until: Date.now() + 30000, failures: 1 });

    await mgr.setFlag(account, 42, 'INBOX', '\\Seen', true);

    expect(persistent.messageFlagsAdd).toHaveBeenCalled();
    expect(ImapFlow).not.toHaveBeenCalled();
  });
});

// ── Primary ladder: cleared by a successful SYNC, not a successful LOGIN (#474 round 4) ──
//
// Yahoo accepts every reconnect and then starves the session. Clearing the refusal counter
// on login success meant the ladder read "refusal #1, 30s" forever, never long enough for
// the provider to recover: the same oscillation fixed for the secondary ladder in v3.5.4,
// now on the primary. The reporter's round-4 log shows it verbatim.
describe('primary refusal ladder vs login success (#474 round 4)', () => {
  it('escalates across login-success cycles and resets only via the human clear', () => {
    const mgr = new ImapManager({ clients: new Set() });
    const account = { id: 'acct-pl-1', imap_host: 'imap.mail.yahoo.com', email_address: 'y@example.test' };
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const delays = [];
    for (let cycle = 0; cycle < 3; cycle++) {
      delays.push(mgr._noteConnectionRefusal(account));
      // The reported loop's beat: a reconnect LOGIN succeeds between refusals. Nothing may
      // reset the count here any more; only a successful sync or the human clear does.
    }
    expect(delays[2]).toBeGreaterThan(delays[0]);
    expect(mgr._connectCooldown.get(account.id).failures).toBe(3);

    mgr.clearConnectCooldown(account.id);               // explicit human action still resets
    expect(mgr._connectCooldown.has(account.id)).toBe(false);
    vi.restoreAllMocks();
  });
});

describe('connectAccount success leaves the refusal count standing (#474 round 4)', () => {
  it('a successful LOGIN no longer wipes the primary ladder', async () => {
    // Drives the REAL connectAccount to success (same scaffolding as the #360 test): an
    // earlier mutation pass showed the accumulation-only test passed with the old
    // clear-on-login restored, which is the helper-only trap again.
    ImapFlow.mockImplementation(function () {
      const client = new EventEmitter();
      client.usable = true;
      client.connect = vi.fn(() => Promise.resolve());
      client.logout = vi.fn(() => Promise.resolve());
      client.close = vi.fn();
      client.noop = vi.fn(() => Promise.resolve());
      return client;
    });
    getConnectionPolicy.mockResolvedValue({ allowPrivateHosts: true, allowInsecureTls: true });
    resolveForConnection.mockResolvedValue({ host: '127.0.0.1', addresses: ['127.0.0.1'], servername: null });
    query.mockReset();
    query.mockResolvedValue({ rows: [] });
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const mgr = new ImapManager(null);
    clearInterval(mgr._healthCheckTimer);
    clearInterval(mgr._snippetSchedulerTimer);
    mgr.disconnectAccount = vi.fn(() => Promise.resolve());
    mgr._attachIdleListeners = vi.fn();
    mgr.syncFolders = vi.fn(() => Promise.resolve());
    mgr.syncMessages = vi.fn(() => Promise.resolve());
    mgr._shouldAutoBackfillOnConnect = vi.fn(() => Promise.resolve(false));
    mgr.backfillAllFolders = vi.fn(() => Promise.resolve());
    mgr._startSyncInterval = vi.fn();
    mgr.broadcast = vi.fn();
    mgr._startPluginSyncTimers = vi.fn(() => Promise.resolve());

    const acct = { id: 'acct-cl-1', user_id: 1, imap_host: 'imap.mail.yahoo.com', imap_port: 993, imap_tls: true, auth_user: 'u', auth_pass: 'enc' };
    // LOGIN succeeds but the initial SYNC fails: the count must survive, because a login
    // is a handshake and only a sync is health (#474). Review sharpened this contract:
    // a SUCCESSFUL initial sync clears immediately, covered by the companion test below.
    mgr.syncMessages = vi.fn(() => Promise.reject(new Error('mailbox busy')));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    mgr._connectCooldown.set(acct.id, { until: Date.now() - 1, failures: 2 });

    const ok = await mgr.connectAccount(acct);

    expect(ok).toBe(true);
    expect(mgr._connectCooldown.get(acct.id)?.failures).toBe(2);
    vi.restoreAllMocks();
  });

  it('a successful initial SYNC clears the ladder immediately', async () => {
    ImapFlow.mockImplementation(function () {
      const client = new EventEmitter();
      client.usable = true;
      client.connect = vi.fn(() => Promise.resolve());
      client.logout = vi.fn(() => Promise.resolve());
      client.close = vi.fn();
      client.noop = vi.fn(() => Promise.resolve());
      return client;
    });
    getConnectionPolicy.mockResolvedValue({ allowPrivateHosts: true, allowInsecureTls: true });
    resolveForConnection.mockResolvedValue({ host: '127.0.0.1', addresses: ['127.0.0.1'], servername: null });
    query.mockReset();
    query.mockResolvedValue({ rows: [] });
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const mgr = new ImapManager(null);
    clearInterval(mgr._healthCheckTimer);
    clearInterval(mgr._snippetSchedulerTimer);
    mgr.disconnectAccount = vi.fn(() => Promise.resolve());
    mgr._attachIdleListeners = vi.fn();
    mgr.syncFolders = vi.fn(() => Promise.resolve());
    mgr.syncMessages = vi.fn(() => Promise.resolve());
    mgr._shouldAutoBackfillOnConnect = vi.fn(() => Promise.resolve(false));
    mgr.backfillAllFolders = vi.fn(() => Promise.resolve());
    mgr._startSyncInterval = vi.fn();
    mgr.broadcast = vi.fn();
    mgr._startPluginSyncTimers = vi.fn(() => Promise.resolve());

    const acct = { id: 'acct-cl-2', user_id: 1, imap_host: 'imap.mail.yahoo.com', imap_port: 993, imap_tls: true, auth_user: 'u', auth_pass: 'enc' };
    mgr._connectCooldown.set(acct.id, { until: Date.now() - 1, failures: 4 });

    expect(await mgr.connectAccount(acct)).toBe(true);
    expect(mgr._connectCooldown.has(acct.id)).toBe(false);
    vi.restoreAllMocks();
  });

  it('a reconnect success clears the account error but never the ladder', async () => {
    // Pins the second delete site the review found unpinned: restoring the old
    // _connectCooldown.delete on the reconnect-success path must fail THIS test.
    const mgr = new ImapManager({ clients: new Set() });
    const account = { id: 'acct-cl-3', user_id: 'u1', email_address: 'y@example.test' };
    mgr._clearAccountError = vi.fn(() => Promise.resolve());
    mgr._connectCooldown.set(account.id, { until: Date.now() - 1, failures: 3 });

    await mgr._onReconnectSuccess(account);

    expect(mgr._clearAccountError).toHaveBeenCalledWith(account);
    expect(mgr._connectCooldown.get(account.id)?.failures).toBe(3);
  });
});

// Prefetch treats the fetchMessageBody gate error as an immediate quiet stop.
describe('prefetch on the gate error (#474 round 4)', () => {
  it('stops at the FIRST gate error without burning the consecutive count or re-arming', async () => {
    const account = { id: 'acct-pg-1', user_id: 'u1', imap_host: 'imap.mail.yahoo.com', email_address: 'y@example.test' };
    const mgr = new ImapManager({ clients: new Set() });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    query.mockReset();
    query.mockImplementation(async (sql) => {
      if (sql.includes('FROM email_accounts')) return { rows: [account] };
      if (sql.includes('id = ANY($1::uuid[])')) return { rows: [101, 102, 103, 104].map(uid => ({ id: `m-${uid}`, uid, folder: 'INBOX' })) };
      return { rows: [] };
    });
    mgr.fetchMessageBody = vi.fn(async () => { throw Object.assign(new Error('Mail server is limiting connections for this account'), { providerRefusing: true }); });
    const armed = vi.spyOn(mgr, '_noteSecondaryRefusal');

    await mgr.prefetchFolderBodies(account.id, ['m-101', 'm-102', 'm-103', 'm-104']);

    expect(mgr.fetchMessageBody).toHaveBeenCalledTimes(1);  // one gate error, immediate stop
    expect(armed).not.toHaveBeenCalled();                   // our own gate never re-arms
    vi.restoreAllMocks();
  });
});

// A uid names a place in a folder, not a message. Replacing a draft passes the Message-ID of
// the copy it means to delete, so a uid read from a stale row, or looked up in the wrong
// account, deletes nothing. Driven through the real pool so the check is what guards the
// EXPUNGE.
describe('server copy identity checks', () => {
  let seq = 0;
  // A server copy is its Message-ID, or { messageId, subject, internalDate, from }.
  function arrange(serverCopies) {
    const account = { id: `acct-pdm-${++seq}`, user_id: 'u1', imap_host: 'imap.example.com', email_address: 'me@example.test', auth_user: 'me', auth_pass: 'enc' };
    const client = Object.assign(new EventEmitter(), {
      usable: true,
      connect: vi.fn(() => Promise.resolve()),
      logout: vi.fn(() => Promise.resolve()),
      close: vi.fn(),
      noop: vi.fn(async () => true),
      getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }),
      // As a server does, it answers with only the attributes asked for.
      fetch: vi.fn(async function* (range, query) {
        for (const uid of String(range).split(',').map(Number)) {
          if (!serverCopies.has(uid)) continue;
          const copy = serverCopies.get(uid);
          const { messageId = null, subject, internalDate, from } = copy !== null && typeof copy === 'object' ? copy : { messageId: copy };
          yield {
            uid,
            ...(query?.envelope && { envelope: { messageId, subject, from: from ? [{ address: from }] : [] } }),
            ...(query?.internalDate && { internalDate }),
          };
        }
      }),
      // Every message, whatever the dates asked for: the search only narrows what is compared.
      search: vi.fn(async () => [...serverCopies.keys()]),
      // A UIDPLUS server, so the delete is a UID EXPUNGE of exactly this uid (see expungeUids).
      capabilities: new Map([['UIDPLUS', true]]),
      messageFlagsAdd: vi.fn().mockResolvedValue(true),
      messageDelete: vi.fn().mockResolvedValue(true),
    });
    ImapFlow.mockImplementation(function () { return client; });
    getConnectionPolicy.mockResolvedValue({ allowPrivateHosts: true, allowInsecureTls: true });
    resolveForConnection.mockResolvedValue({ host: '127.0.0.1', addresses: ['127.0.0.1'], servername: null });
    query.mockReset();
    query.mockResolvedValue({ rows: [account] });
    decodeMimeWords.mockImplementation(s => s);
    return { mgr: new ImapManager({ clients: new Set() }), account, client };
  }
  afterEach(() => decodeMimeWords.mockReset());

  it.each([
    ['<invoice@example.test>', true],
    ['<other-invoice@example.test>', false],
    [null, false],
  ])('checks the exact live copy identity %j before allowing an automatic strip', async (serverId, expected) => {
    const { mgr, account, client } = arrange(new Map([[7, serverId]]));
    expect(await mgr.hasMessageCopy(account, 7, 'INBOX', '<invoice@example.test>')).toBe(expected);
    expect(client.getMailboxLock).toHaveBeenCalledWith('INBOX');
    expect(client.messageDelete).not.toHaveBeenCalled();
  });

  it('accepts the string UID returned by PostgreSQL BIGINT columns', async () => {
    const { mgr, account, client } = arrange(new Map([[7, '<invoice@example.test>']]));
    expect(await mgr.hasMessageCopy(account, '7', 'INBOX', '<invoice@example.test>')).toBe(true);
    expect(client.messageDelete).not.toHaveBeenCalled();
  });

  it('does not count a missing server UID as a surviving copy', async () => {
    const { mgr, account } = arrange(new Map());
    expect(await mgr.hasMessageCopy(account, 7, 'INBOX', '<invoice@example.test>')).toBe(false);
  });

  it('does not delete a copied UID after the destination UID validity changes', async () => {
    const { mgr, account, client } = arrange(new Map([[7, '<old@example.test>']]));
    client.mailbox = { uidValidity: 43n };
    expect(await mgr.permanentDeleteMessage(account, 7, 'Drafts', { expectUidValidity: 42n })).toBe(false);
    expect(client.messageDelete).not.toHaveBeenCalled();
  });

  it('requests a fresh post-copy pass for a non-UIDPLUS copy', async () => {
    const { mgr, account, client } = arrange(new Map());
    client.messageCopy = vi.fn().mockResolvedValue({});
    const sync = vi.spyOn(mgr, 'syncFolderOnDemand').mockResolvedValue();
    const hook = vi.spyOn(pluginRegistry, 'runHook').mockResolvedValue([]);
    try {
      expect(await mgr.copyMessage(account.id, 7, 'INBOX', 'Todo')).toBeNull();
      expect(sync).toHaveBeenCalledWith(account, 'Todo', { freshAfterActive: true });
      expect(hook).toHaveBeenCalledWith('afterLabelCopy', expect.objectContaining({ destinationSync: sync.mock.results[0].value }));
    } finally { hook.mockRestore(); }
  });

  it('passes the rejected post-copy sync to observers while logging it without blocking COPY', async () => {
    const { mgr, account, client } = arrange(new Map());
    clearInterval(mgr._folderStatusTimer);
    client.messageCopy = vi.fn().mockResolvedValue({});
    const error = new Error('destination FETCH failed');
    const sync = vi.spyOn(mgr, 'syncFolderOnDemand').mockImplementation(() => Promise.reject(error));
    const hook = vi.spyOn(pluginRegistry, 'runHook').mockResolvedValue([]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await mgr.copyMessage(account.id, 7, 'INBOX', 'Todo')).toBeNull();
      const destinationSync = hook.mock.calls.find(([name]) => name === 'afterLabelCopy')[1].destinationSync;
      expect(destinationSync).toBe(sync.mock.results[0].value);
      await expect(destinationSync).rejects.toBe(error);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('destination FETCH failed'));
    } finally { hook.mockRestore(); warn.mockRestore(); sync.mockRestore(); }
  });

  it('rejects and compensates COPY when concurrent source removal leaves no cached destination', async () => {
    const { mgr, account, client } = arrange(new Map());
    clearInterval(mgr._folderStatusTimer);
    client.messageCopy = vi.fn().mockResolvedValue({ uidValidity: 42n, uidMap: new Map([[7, 99]]) });
    query.mockImplementation(async sql => ({ rows: sql.includes('FROM email_accounts') ? [account] : [] }));
    const rollback = vi.spyOn(mgr, 'permanentDeleteMessage').mockResolvedValue(true);
    const hook = vi.spyOn(pluginRegistry, 'runHook').mockResolvedValue([]);
    try {
      const result = await mgr.copyMessage(account.id, 7, 'INBOX', 'Todo').catch(error => error);
      expect(result).toBeInstanceOf(Error);
      expect(rollback).toHaveBeenCalledWith(account, 99, 'Todo', { expectUidValidity: 42n });
      expect(hook).not.toHaveBeenCalledWith('afterLabelCopy', expect.anything());
    } finally { hook.mockRestore(); }
  });

  it.each([['42', 42n, true], ['41', 42n, false], ['42', undefined, false]])('accepts a cached COPY conflict only in its confirmed UID epoch (%s, %s)', async (cachedEpoch, copyEpoch, accepted) => {
    const { mgr, account, client } = arrange(new Map());
    clearInterval(mgr._folderStatusTimer);
    client.messageCopy = vi.fn().mockResolvedValue({ uidValidity: copyEpoch, uidMap: new Map([[7, 99]]) });
    query.mockImplementation(async (sql, params) => {
      if (sql.includes('FROM email_accounts')) return { rows: [account] };
      if (sql.includes('JOIN folders f')) return { rows: cachedEpoch === params[3] ? [{}] : [] };
      return { rows: [] };
    });
    const rollback = vi.spyOn(mgr, 'permanentDeleteMessage').mockResolvedValue(true);
    const hook = vi.spyOn(pluginRegistry, 'runHook').mockResolvedValue([]);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await mgr.copyMessage(account.id, 7, 'INBOX', 'Todo').catch(error => error);
      const [sql, params] = query.mock.calls.find(([sql]) => sql.includes('JOIN folders f'));
      expect(params).toEqual([account.id, 'Todo', 99, String(copyEpoch ?? '')]);
      for (const predicate of ['f.account_id = m.account_id', 'f.path = m.folder', 'm.account_id = $1', 'm.folder = $2', 'm.uid = $3', 'f.uid_validity::text = $4']) expect(sql).toContain(predicate);
      if (accepted) {
        expect(result).toBe(99);
        expect(rollback).not.toHaveBeenCalled();
        expect(hook).toHaveBeenCalledWith('afterLabelCopy', expect.objectContaining({ newUid: 99 }));
      } else {
        expect(result).toBeInstanceOf(Error);
        if (copyEpoch == null) {
          expect(rollback).not.toHaveBeenCalled();
          expect(log).toHaveBeenCalledWith(expect.stringContaining('Cannot safely roll back copy'));
        } else expect(rollback).toHaveBeenCalledWith(account, 99, 'Todo', { expectUidValidity: copyEpoch });
        expect(hook).not.toHaveBeenCalledWith('afterLabelCopy', expect.anything());
      }
    } finally { hook.mockRestore(); log.mockRestore(); }
  });

  it('rolls back a server copy if inserting its local row fails', async () => {
    const { mgr, account, client } = arrange(new Map());
    const insertError = new Error('insert failed');
    client.messageCopy = vi.fn().mockResolvedValue({ uidValidity: 42n, uidMap: new Map([[7, 99]]) });
    query.mockResolvedValueOnce({ rows: [account] }).mockRejectedValueOnce(insertError);
    const rollback = vi.spyOn(mgr, 'permanentDeleteMessage').mockResolvedValue(true);
    const hook = vi.spyOn(pluginRegistry, 'runHook').mockResolvedValue([]);
    try {
      await expect(mgr.copyMessage(account.id, 7, 'INBOX', 'Todo')).rejects.toBe(insertError);
      expect(rollback).toHaveBeenCalledWith(account, 99, 'Todo', { expectUidValidity: 42n });
      expect(hook).not.toHaveBeenCalledWith('afterLabelCopy', expect.anything());
    } finally { hook.mockRestore(); }
  });

  it('deletes the uid when the server copy carries the expected Message-ID', async () => {
    const { mgr, account, client } = arrange(new Map([[7, '<old@example.test>']]));
    expect(await mgr.permanentDeleteMessage(account, 7, 'Drafts', { expectMessageId: '<old@example.test>' })).toBe(true);
    expect(client.getMailboxLock).toHaveBeenCalledWith('Drafts');
    expect(client.messageDelete).toHaveBeenCalledWith('7', { uid: true });
  });

  it('compares Message-IDs without their angle brackets', async () => {
    const { mgr, account, client } = arrange(new Map([[7, '<old@example.test>']]));
    expect(await mgr.permanentDeleteMessage(account, 7, 'Drafts', { expectMessageId: 'old@example.test' })).toBe(true);
    expect(client.messageDelete).toHaveBeenCalledTimes(1);
  });

  it('deletes nothing when another message now holds the uid', async () => {
    const { mgr, account, client } = arrange(new Map([[7, '<someone-elses@example.test>']]));
    expect(await mgr.permanentDeleteMessage(account, 7, 'Drafts', { expectMessageId: '<old@example.test>' })).toBe(false);
    expect(client.messageDelete).not.toHaveBeenCalled();
  });

  // Nothing holds the uid any more, which is where a delete would have left it.
  it('counts a uid no longer on the server as deleted, expunging nothing', async () => {
    const { mgr, account, client } = arrange(new Map());
    expect(await mgr.permanentDeleteMessage(account, 7, 'Drafts', { expectMessageId: '<old@example.test>' })).toBe(true);
    expect(client.messageFlagsAdd).not.toHaveBeenCalled();
    expect(client.messageDelete).not.toHaveBeenCalled();
  });

  it.each([[null], ['']])('deletes nothing when the expected Message-ID is %j', async (expectMessageId) => {
    const { mgr, account, client } = arrange(new Map([[7, null]]));
    expect(await mgr.permanentDeleteMessage(account, 7, 'Drafts', { expectMessageId })).toBe(false);
    expect(client.messageDelete).not.toHaveBeenCalled();
  });

  it('without an expected Message-ID deletes as before, with no extra FETCH', async () => {
    const { mgr, account, client } = arrange(new Map([[7, '<old@example.test>']]));
    expect(await mgr.permanentDeleteMessage(account, 7, 'Drafts')).toBe(true);
    expect(client.fetch).not.toHaveBeenCalled();
    expect(client.messageDelete).toHaveBeenCalledWith('7', { uid: true });
  });

  // messageParser stores a Message-ID cut at 500 characters, so the row of a message with a
  // longer one holds a prefix of what the server copy carries.
  const LONG_ID = `<${'x'.repeat(600)}@example.test>`;

  it('deletes the uid when the row holds the Message-ID cut at the storage cap', async () => {
    const { mgr, account, client } = arrange(new Map([[7, LONG_ID]]));
    expect(await mgr.permanentDeleteMessage(account, 7, 'Trash', { expectMessageId: LONG_ID.slice(0, 500) })).toBe(true);
    expect(client.messageDelete).toHaveBeenCalledWith('7', { uid: true });
  });

  it('deletes nothing when a cut Message-ID is not the start of the server copy\'s', async () => {
    const { mgr, account, client } = arrange(new Map([[7, `<${'y'.repeat(600)}@example.test>`]]));
    expect(await mgr.permanentDeleteMessage(account, 7, 'Trash', { expectMessageId: LONG_ID.slice(0, 500) })).toBe(false);
    expect(client.messageDelete).not.toHaveBeenCalled();
  });

  it('does not take a short Message-ID for the start of a longer one', async () => {
    const { mgr, account, client } = arrange(new Map([[7, '<old@example.test.other>']]));
    expect(await mgr.permanentDeleteMessage(account, 7, 'Trash', { expectMessageId: '<old@example.test' })).toBe(false);
    expect(client.messageDelete).not.toHaveBeenCalled();
  });

  // A row of the messages table, and the server copy sync filed it from: sync stores the copy's
  // INTERNALDATE as the row's date and its first From address as from_email.
  const AT = new Date('2026-10-21T09:00:00Z');
  const LATER = new Date('2026-10-21T09:00:01Z');
  const row = (fields) => ({ message_id: null, date: AT, from_email: 'scanner@example.test', subject: 'Scan', ...fields });
  const scan = (fields) => ({ messageId: null, internalDate: AT, from: 'scanner@example.test', subject: 'Scan', ...fields });

  it.each([
    ['the row has none and the server copy has one', row(), scan({ messageId: '<second@example.test>' })],
    ['the row has <> and the server copy has one', row({ message_id: '<>' }), scan({ messageId: '<second@example.test>' })],
    ['the row has one and the server copy has none', row({ message_id: '<first@example.test>' }), scan()],
  ])('deletes nothing when only one side has a Message-ID: %s', async (_case, expectRow, copy) => {
    const { mgr, account, client } = arrange(new Map([[7, copy]]));
    expect(await mgr.permanentDeleteMessage(account, 7, 'Trash', { expectRow })).toBe(false);
    expect(client.messageDelete).not.toHaveBeenCalled();
  });

  it('deletes a server copy with no Message-ID whose INTERNALDATE, sender and subject are the row\'s', async () => {
    const { mgr, account, client } = arrange(new Map([[7, scan()]]));
    expect(await mgr.permanentDeleteMessage(account, 7, 'Trash', { expectRow: row() })).toBe(true);
    expect(client.fetch).toHaveBeenCalledWith('7', { uid: true, envelope: true, internalDate: true }, { uid: true });
    expect(client.messageDelete).toHaveBeenCalledWith('7', { uid: true });
  });

  it.each([
    ['another INTERNALDATE', row(), scan({ internalDate: LATER })],
    ['another subject', row(), scan({ subject: 'Invoice' })],
    // The two cases from the #666 review: the same subject and time from another sender, and no
    // subject on either.
    ['another sender', row(), scan({ from: 'printer@example.test' })],
    ['no subject and another sender', row({ subject: '(no subject)' }), scan({ subject: '', from: 'printer@example.test' })],
    ['no date on either side', row({ date: null }), scan({ internalDate: null })],
  ])('deletes nothing when neither has a Message-ID and they have %s', async (_case, expectRow, copy) => {
    const { mgr, account, client } = arrange(new Map([[7, copy]]));
    expect(await mgr.permanentDeleteMessage(account, 7, 'Trash', { expectRow })).toBe(false);
    expect(client.messageDelete).not.toHaveBeenCalled();
  });

  it('compares the sender without regard to case', async () => {
    const { mgr, account, client } = arrange(new Map([[7, scan({ from: 'Scanner@Example.test' })]]));
    expect(await mgr.permanentDeleteMessage(account, 7, 'Trash', { expectRow: row() })).toBe(true);
    expect(client.messageDelete).toHaveBeenCalledWith('7', { uid: true });
  });

  it('takes the sender from a mailbox and host, as parseMessage does', async () => {
    const { mgr, account, client } = arrange(new Map());
    client.fetch = vi.fn(async function* () {
      yield { uid: 7, envelope: { messageId: null, subject: 'Scan', from: [{ mailbox: 'scanner', host: 'example.test' }] }, internalDate: AT };
    });
    expect(await mgr.permanentDeleteMessage(account, 7, 'Trash', { expectRow: row() })).toBe(true);
    expect(client.messageDelete).toHaveBeenCalledWith('7', { uid: true });
  });

  it('compares the subject as sync stores it, decoded and trimmed', async () => {
    const { mgr, account, client } = arrange(new Map([[7, scan({ subject: ' =?UTF-8?Q?Caf=C3=A9?= ' })]]));
    decodeMimeWords.mockImplementation(s => s.replace('=?UTF-8?Q?Caf=C3=A9?=', 'Café'));
    expect(await mgr.permanentDeleteMessage(account, 7, 'Trash', { expectRow: row({ subject: 'Café' }) })).toBe(true);
    expect(client.messageDelete).toHaveBeenCalledWith('7', { uid: true });
  });

  // Without a subject in the envelope, sync takes the row's from the Subject header, or stores
  // '(no subject)', and the header is not fetched here.
  it('compares only INTERNALDATE and sender when the server copy\'s envelope has no subject', async () => {
    const { mgr, account, client } = arrange(new Map([[7, scan({ subject: '' })]]));
    expect(await mgr.permanentDeleteMessage(account, 7, 'Trash', { expectRow: row({ subject: 'From the Subject header' }) })).toBe(true);
    expect(client.messageDelete).toHaveBeenCalledWith('7', { uid: true });
  });

  // Nothing a row with no Message-ID stores tells apart two messages with its INTERNALDATE, sender
  // and subject, so with two in the folder it could be either.
  it('deletes nothing when another message in the folder matches the row as well', async () => {
    const { mgr, account, client } = arrange(new Map([[7, scan()], [8, scan()]]));
    expect(await mgr.permanentDeleteMessage(account, 7, 'Trash', { expectRow: row() })).toBe(false);
    // The days around the row's date, wide enough for any server's time zone.
    expect(client.search).toHaveBeenCalledWith({ since: new Date('2026-10-19T00:00:00Z'), before: new Date('2026-10-24T00:00:00Z') }, { uid: true });
    expect(client.messageDelete).not.toHaveBeenCalled();
  });

  it('deletes the copy when nothing else in the folder matches the row', async () => {
    const { mgr, account, client } = arrange(new Map([
      [7, scan()],
      [8, scan({ internalDate: LATER })],
      [9, scan({ from: 'printer@example.test' })],
      [10, scan({ messageId: '<scan@example.test>' })],
    ]));
    expect(await mgr.permanentDeleteMessage(account, 7, 'Trash', { expectRow: row() })).toBe(true);
    expect(client.messageDelete).toHaveBeenCalledWith('7', { uid: true });
  });

  it('deletes nothing when the folder cannot be searched for another match', async () => {
    const { mgr, account, client } = arrange(new Map([[7, scan()]]));
    client.search.mockResolvedValue(false);
    expect(await mgr.permanentDeleteMessage(account, 7, 'Trash', { expectRow: row() })).toBe(false);
    expect(client.messageDelete).not.toHaveBeenCalled();
  });

  // Copies that share a Message-ID can be taken for each other, an accepted limit.
  it('does not search the folder for a row with a Message-ID', async () => {
    const { mgr, account, client } = arrange(new Map([[7, '<a@example.test>'], [8, '<a@example.test>']]));
    expect(await mgr.permanentDeleteMessage(account, 7, 'Trash', { expectRow: row({ message_id: '<a@example.test>' }) })).toBe(true);
    expect(client.search).not.toHaveBeenCalled();
  });

  // The bulk delete of rows already in Trash. Rows hold PostgreSQL BIGINT uids as strings.
  it('bulkPermanentDelete deletes only the uids whose server copy is the row\'s message', async () => {
    const { mgr, account, client } = arrange(new Map([[7, '<a@example.test>'], [8, '<someone-elses@example.test>']]));
    const expectRows = new Map([[7, row({ message_id: '<a@example.test>' })], [8, row({ message_id: '<b@example.test>' })]]);
    expect(await mgr.bulkPermanentDelete(account, ['7', '8'], 'Trash', { expectRows }))
      .toEqual({ succeeded: ['7'], failed: [], mismatched: ['8'] });
    expect(client.fetch).toHaveBeenCalledTimes(1);
    expect(client.search).not.toHaveBeenCalled();
    expect(client.messageDelete).toHaveBeenCalledTimes(1);
    expect(client.messageDelete).toHaveBeenCalledWith('7', { uid: true });
  });

  it('bulkPermanentDelete counts a uid no longer on the server as deleted, expunging nothing for it', async () => {
    const { mgr, account, client } = arrange(new Map([[7, '<a@example.test>']]));
    const expectRows = new Map([[7, row({ message_id: '<a@example.test>' })], [8, row({ message_id: '<b@example.test>' })]]);
    expect(await mgr.bulkPermanentDelete(account, [7, 8], 'Trash', { expectRows }))
      .toEqual({ succeeded: [7, 8], failed: [], mismatched: [] });
    expect(client.messageDelete).toHaveBeenCalledWith('7', { uid: true });
  });

  it('bulkPermanentDelete expunges nothing when no server copy matches', async () => {
    const { mgr, account, client } = arrange(new Map([[8, '<someone-elses@example.test>']]));
    expect(await mgr.bulkPermanentDelete(account, [8], 'Trash', { expectRows: new Map([[8, row({ message_id: '<b@example.test>' })]]) }))
      .toEqual({ succeeded: [], failed: [], mismatched: [8] });
    expect(client.messageFlagsAdd).not.toHaveBeenCalled();
    expect(client.messageDelete).not.toHaveBeenCalled();
  });

  it('bulkPermanentDelete checks a row with no Message-ID by INTERNALDATE, sender and subject', async () => {
    const { mgr, account, client } = arrange(new Map([
      [7, '<a@example.test>'],
      [8, scan()],
      [9, scan({ messageId: '<z@example.test>' })],
      [10, scan({ internalDate: LATER })],
      [11, scan({ from: 'printer@example.test' })],
    ]));
    const expectRows = new Map([[7, row({ message_id: '<a@example.test>' })], [8, row()], [9, row({ message_id: '<>' })], [10, row()], [11, row()]]);
    expect(await mgr.bulkPermanentDelete(account, [7, 8, 9, 10, 11], 'Trash', { expectRows }))
      .toEqual({ succeeded: [7, 8], failed: [], mismatched: [9, 10, 11] });
    expect(client.fetch).toHaveBeenCalledWith('7,8,9,10,11', { uid: true, envelope: true, internalDate: true }, { uid: true });
    expect(client.messageDelete).toHaveBeenCalledWith('7,8', { uid: true });
  });

  it('bulkPermanentDelete leaves a row with no Message-ID that another message in the folder also matches', async () => {
    const { mgr, account, client } = arrange(new Map([[7, scan()], [8, scan()], [9, scan({ subject: 'Invoice' })]]));
    const expectRows = new Map([[7, row()], [9, row({ subject: 'Invoice' })]]);
    expect(await mgr.bulkPermanentDelete(account, [7, 9], 'Trash', { expectRows }))
      .toEqual({ succeeded: [9], failed: [], mismatched: [7] });
    // Both rows' dates fall on one day, so one search serves them both.
    expect(client.search).toHaveBeenCalledTimes(1);
    expect(client.messageDelete).toHaveBeenCalledWith('9', { uid: true });
  });

  it('bulkPermanentDelete reports the uids it tried, and those already gone, when the expunge fails and is verified', async () => {
    const { mgr, account, client } = arrange(new Map([[7, '<a@example.test>'], [8, '<someone-elses@example.test>'], [9, '<c@example.test>']]));
    client.messageDelete.mockRejectedValueOnce(new Error('connection lost'));
    client.search = vi.fn(async () => [9]); // 7 went, 9 is still there
    const expectRows = new Map([7, 8, 9, 10].map(uid => [uid, row({ message_id: `<${'abcd'[uid - 7]}@example.test>` })]));
    expect(await mgr.bulkPermanentDelete(account, [7, 8, 9, 10], 'Trash', { expectRows }))
      .toEqual({ succeeded: [7, 10], failed: [9], mismatched: [8] });
    expect(client.search).toHaveBeenCalledWith({ uid: '7,9' }, { uid: true });
  });

  it('bulkPermanentDelete counts every uid it tried as failed when the expunge fails and cannot be verified', async () => {
    const { mgr, account, client } = arrange(new Map([[7, '<a@example.test>'], [8, '<someone-elses@example.test>']]));
    client.messageDelete.mockRejectedValueOnce(new Error('connection lost'));
    client.search = vi.fn(async () => { throw new Error('connection lost'); });
    const expectRows = new Map([7, 8, 9].map(uid => [uid, row({ message_id: `<${'abc'[uid - 7]}@example.test>` })]));
    expect(await mgr.bulkPermanentDelete(account, [7, 8, 9], 'Trash', { expectRows }))
      .toEqual({ succeeded: [9], failed: [7], mismatched: [8] });
  });

  it('a FETCH answered with an unsolicited flags-only response for the uid still finds its Message-ID', async () => {
    const { mgr, account, client } = arrange(new Map());
    client.fetch = vi.fn(async function* () {
      yield { uid: 7, envelope: { messageId: '<a@example.test>' } };
      yield { uid: 7, flags: new Set(['\\Seen']) };
    });
    expect(await mgr.permanentDeleteMessage(account, 7, 'Trash', { expectMessageId: '<a@example.test>' })).toBe(true);
    expect(await mgr.bulkPermanentDelete(account, [7], 'Trash', { expectRows: new Map([[7, row({ message_id: '<a@example.test>' })]]) }))
      .toEqual({ succeeded: [7], failed: [], mismatched: [] });
    expect(client.messageDelete).toHaveBeenCalledTimes(2);
  });

  it('bulkPermanentDelete without expected rows deletes as before, with no FETCH', async () => {
    const { mgr, account, client } = arrange(new Map([[7, '<a@example.test>'], [8, '<b@example.test>']]));
    expect(await mgr.bulkPermanentDelete(account, [7, 8], 'Trash')).toEqual({ succeeded: [7, 8], failed: [], mismatched: [] });
    expect(client.fetch).not.toHaveBeenCalled();
    expect(client.messageDelete).toHaveBeenCalledWith('7,8', { uid: true });
  });
});

// A socket is authenticated once, at upgrade, so a revoked session's socket keeps receiving
// its user's broadcasts until something closes it. The auth routes call closeSockets for that.
describe('closeSockets', () => {
  function arrange() {
    const socket = (userId, sessionId) => ({ userId, sessionId, close: vi.fn() });
    const sockets = {
      mine: socket('u1', 's1'),
      myOtherDevice: socket('u1', 's2'),
      someoneElse: socket('u2', 's3'),
      // Still in its session lookup: websocket.js has not set a userId yet.
      authenticating: socket(undefined, undefined),
    };
    return { sockets, ctx: { wss: { clients: new Set(Object.values(sockets)) } } };
  }
  const nextTurn = () => new Promise(resolve => setImmediate(resolve));

  it('closes only the sockets opened by the given session', async () => {
    const { sockets, ctx } = arrange();
    ImapManager.prototype.closeSockets.call(ctx, 'u1', { sessionId: 's1', reason: 'Locked' });
    await nextTurn();
    expect(sockets.mine.close).toHaveBeenCalledWith(1008, 'Locked');
    expect(sockets.myOtherDevice.close).not.toHaveBeenCalled();
    expect(sockets.someoneElse.close).not.toHaveBeenCalled();
    expect(sockets.authenticating.close).not.toHaveBeenCalled();
  });

  it('closes every socket of the user when no session is given', async () => {
    const { sockets, ctx } = arrange();
    ImapManager.prototype.closeSockets.call(ctx, 'u1');
    await nextTurn();
    expect(sockets.mine.close).toHaveBeenCalledWith(1008, 'Unauthorized');
    expect(sockets.myOtherDevice.close).toHaveBeenCalledWith(1008, 'Unauthorized');
    expect(sockets.someoneElse.close).not.toHaveBeenCalled();
    expect(sockets.authenticating.close).not.toHaveBeenCalled();
  });

  it("closes every socket of the user but the excepted session's", async () => {
    const { sockets, ctx } = arrange();
    ImapManager.prototype.closeSockets.call(ctx, 'u1', { exceptSessionId: 's1' });
    await nextTurn();
    expect(sockets.mine.close).not.toHaveBeenCalled();
    expect(sockets.myOtherDevice.close).toHaveBeenCalledWith(1008, 'Unauthorized');
    expect(sockets.someoneElse.close).not.toHaveBeenCalled();
    expect(sockets.authenticating.close).not.toHaveBeenCalled();
  });

  it('closes nothing without a userId, not even a socket still authenticating', async () => {
    const { sockets, ctx } = arrange();
    ImapManager.prototype.closeSockets.call(ctx, undefined);
    await nextTurn();
    for (const ws of Object.values(sockets)) expect(ws.close).not.toHaveBeenCalled();
  });

  it('waits a turn, so it also closes a socket that authenticates just after the call', async () => {
    const { sockets, ctx } = arrange();
    ImapManager.prototype.closeSockets.call(ctx, 'u1', { sessionId: 's1' });
    // An upgrade whose session lookup was answered in the same read from the store as the write
    // that ended the session authenticates a microtask after that write's callback.
    await Promise.resolve();
    Object.assign(sockets.authenticating, { userId: 'u1', sessionId: 's1' });
    await nextTurn();
    expect(sockets.authenticating.close).toHaveBeenCalledWith(1008, 'Unauthorized');
  });
});

describe('attachmentsFromStructure (#457)', () => {
  it('lists the attachments from BODYSTRUCTURE alone, as fetchMessageBody stores them, without inline images', () => {
    const msg = { bodyStructure: { type: 'multipart/mixed', childNodes: [
      { part: '1', type: 'text/plain', parameters: { charset: 'utf-8' } },
      { part: '2', type: 'image/png', id: '<logo@x>', disposition: 'inline' },
      { part: '3', type: 'application/vnd.ms-excel.sheet.macroEnabled.12', disposition: 'attachment',
        dispositionParameters: { filename: 'budget.xlsm' }, size: 1234, encoding: 'base64' },
    ] } };
    const out = attachmentsFromStructure(msg);
    expect(out.map(a => [a.part, a.filename, a.type])).toEqual([
      ['3', 'budget.xlsm', 'application/vnd.ms-excel.sheet.macroEnabled.12'],
    ]);
    const fetchShape = { textParts: [], attachments: [] };
    walkStructure(msg.bodyStructure, fetchShape);
    expect(out).toEqual(fetchShape.attachments);
  });

  it('is empty without a structure', () => {
    expect(attachmentsFromStructure({})).toEqual([]);
    expect(attachmentsFromStructure(null)).toEqual([]);
  });
});

// ── Reply-draft markers: a Drafts folder that gained rows (#538) ───────────────
//
// The Inbox's reply-draft markers come from synced rows. A draft saved in another client arrives
// read (\Seen), so it never enters new_messages, and nothing told the client to re-check the
// markers until it reloaded. A sync that inserts rows into a Drafts folder now says so.
describe('syncMessages — tells the client when a Drafts folder gained rows', () => {
  const account = {
    id: 'acct-drafts', user_id: 'user-1', email_address: 'me@example.com', gtd_enabled: false,
    categorization_enabled: false, imap_host: 'imap.example.com', folder_mappings: { drafts: 'Entwürfe' },
  };
  let folderRow;
  async function sync(folder, { isNew = true, isRead = true } = {}) {
    const client = {
      noop: vi.fn(async () => true),
      getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }),
      mailbox: { exists: 1, uidValidity: 100, highestModseq: 500n },
      fetch: vi.fn(async function* () { yield { uid: 501 }; }),
    };
    query.mockReset();
    query.mockImplementation((sql) => {
      if (sql.includes('SELECT uid_validity, highest_modseq, notify_from_uid, notify_uid_validity FROM folders')) return Promise.resolve({ rows: [{ uid_validity: 100, highest_modseq: '500' }] });
      if (sql.includes('COUNT(*) FILTER (WHERE is_read = false)') && !sql.includes('UPDATE folders')) return Promise.resolve({ rows: [{ n: 0 }] });
      if (sql.includes('COALESCE(MAX(uid), 0)')) return Promise.resolve({ rows: [{ max_uid: 0 }] });
      if (sql.includes('INSERT INTO messages')) return Promise.resolve({ rows: [{ id: 'draft-row', is_new: isNew }] });
      if (sql.includes('SELECT account_id, path, special_use, no_select FROM folders')) return Promise.resolve({ rows: folderRow ? [folderRow] : [] });
      return Promise.resolve({ rows: [] });
    });
    parseMessage.mockReset();
    parseMessage.mockResolvedValue({
      uid: 501, messageId: '<d1@x>', subject: 'Re: Plans', fromName: 'Me', fromEmail: 'me@example.com',
      to: [], cc: [], replyTo: [], inReplyTo: '<p1@x>', references: '<p1@x>', date: new Date('2026-10-08T10:00:00Z'),
      snippet: 'draft', isRead, isStarred: false, hasAttachments: false, flags: isRead ? ['\\Draft', '\\Seen'] : ['\\Draft'],
      isBulk: false, parsedHeaders: {},
    });
    // An unread arrival also schedules a body prefetch (setImmediate) and classification; stub
    // both, or the prefetch throws after the test has finished.
    const mgr = { pluginFacade: {}, broadcast: vi.fn(), prefetchNewMessageBodies: vi.fn(async () => {}), maybeClassifyNewMessage: vi.fn() };
    await ImapManager.prototype.syncMessages.call(mgr, account, client, folder, 100, false, true);
    return mgr.broadcast.mock.calls.map(([event, userId]) => [event.type, event.accountId, userId]);
  }
  let hasActive, runHook;
  beforeEach(() => {
    folderRow = null;
    hasActive = vi.spyOn(pluginRegistry, 'hasActiveAsync').mockResolvedValue(false);
    runHook = vi.spyOn(pluginRegistry, 'runHook').mockResolvedValue([]);
  });
  afterEach(() => { hasActive.mockRestore(); runHook.mockRestore(); });

  it('a read draft synced into the folder flagged \\Drafts', async () => {
    folderRow = { account_id: 'acct-drafts', path: 'Drafts', special_use: '\\Drafts', no_select: false };
    expect(await sync('Drafts')).toEqual([['drafts_changed', 'acct-drafts', 'user-1']]);
  });

  it('the mapped Drafts folder, without the flag', async () => {
    folderRow = { account_id: 'acct-drafts', path: 'Entwürfe', special_use: null, no_select: false };
    expect(await sync('Entwürfe')).toEqual([['drafts_changed', 'acct-drafts', 'user-1']]);
  });

  it('an unread draft too, alongside its new_messages', async () => {
    folderRow = { account_id: 'acct-drafts', path: 'Drafts', special_use: '\\Drafts', no_select: false };
    const events = await sync('Drafts', { isRead: false });
    expect(events.filter(([type]) => type === 'drafts_changed')).toHaveLength(1);
    expect(events.map(([type]) => type)).toContain('new_messages');
  });

  it('not for another folder, a sync that inserted nothing, or the Inbox', async () => {
    folderRow = { account_id: 'acct-drafts', path: 'Junk', special_use: '\\Junk', no_select: false };
    expect(await sync('Junk')).toEqual([]);
    folderRow = { account_id: 'acct-drafts', path: 'Drafts', special_use: '\\Drafts', no_select: false };
    expect(await sync('Drafts', { isNew: false })).toEqual([]);
    expect(await sync('INBOX')).toEqual([]);
    // The Inbox never pays for the folder lookup.
    expect(query.mock.calls.some(([sql]) => sql.includes('SELECT account_id, path, special_use, no_select FROM folders'))).toBe(false);
  });

  it('a failed notice never fails the sync', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(noteDraftsChanged({ broadcast: vi.fn() }, account, 'Drafts')).resolves.toBeUndefined();
      query.mockReset();
      query.mockRejectedValue(new Error('db down'));
      await expect(noteDraftsChanged({ broadcast: vi.fn() }, account, 'Drafts')).resolves.toBeUndefined();
      query.mockReset();
      query.mockResolvedValue({ rows: [{ account_id: 'acct-drafts', path: 'Drafts', special_use: '\\Drafts' }] });
      await expect(noteDraftsChanged({}, account, 'Drafts')).resolves.toBeUndefined();
    } finally {
      warn.mockRestore();
    }
  });
});

// #677: every command of a body fetch is a round trip to the mail server, and on Gmail they
// are what opening a message waits for. Text parts are fetched one at a time (some servers
// garble a batched one), so batching them as well was a command for nothing.
describe('the commands a body fetch sends', () => {
  let seq = 900;
  const alternative = {
    type: 'multipart/alternative',
    childNodes: [
      { part: '1', type: 'text/plain', encoding: '7bit', parameters: { charset: 'utf-8' } },
      { part: '2', type: 'text/html', encoding: '7bit', parameters: { charset: 'utf-8' } },
    ],
  };
  // A fake server holding one message. answersAlone: the parts a fetch of that part alone
  // returns (others come back empty), so a server that only answers batched requests can be
  // played too.
  // fails(command, client): true makes that command throw on that client (0 is the first one
  // made); drops: a throw drops that client's connection, so every command after it throws too.
  // silent(command): true answers that command OK with no message at all, as a gateway that drops a
  // message it can't serve whole does (#935).
  function serve(host, structure, parts, { answersAlone = Object.keys(parts), batched = {}, fails = () => false, drops = false, silent = () => false } = {}) {
    const account = { id: `acct-cmds-${++seq}`, user_id: 'u1', imap_host: host, email_address: 'p@example.test', auth_user: 'p', auth_pass: 'enc' };
    const commands = [];
    let made = 0;
    ImapFlow.mockImplementation(function () {
      const client = new EventEmitter();
      const index = made++;
      let dropped = false;
      client.usable = true;
      client.connect = vi.fn(() => Promise.resolve());
      client.logout = vi.fn(() => Promise.resolve());
      client.close = vi.fn();
      client.getMailboxLock = vi.fn(async () => ({ release() {} }));
      client.fetch = vi.fn(async function* (range, fetchQuery) {
        const wanted = fetchQuery.bodyParts || [];
        const command = [fetchQuery.bodyStructure ? 'BODYSTRUCTURE' : null, ...wanted].filter(Boolean).join(' ');
        commands.push(command);
        if (dropped || fails(command, index)) {
          if (drops) dropped = true;
          throw new Error('ECONNRESET');
        }
        if (silent(command, index)) return;
        const alone = wanted.length === 1;
        yield {
          uid: 42,
          bodyStructure: fetchQuery.bodyStructure ? structure : undefined,
          bodyParts: fetchQuery.bodyParts
            ? new Map(wanted.filter(p => p in parts).map(p => [p, Buffer.from(alone ? (answersAlone.includes(p) ? parts[p] : '') : (batched[p] ?? parts[p]))]))
            : undefined,
        };
      });
      return client;
    });
    getConnectionPolicy.mockResolvedValue({ allowPrivateHosts: true, allowInsecureTls: true });
    resolveForConnection.mockResolvedValue({ host: '127.0.0.1', addresses: ['127.0.0.1'], servername: null });
    return { mgr: new ImapManager({ clients: new Set() }), account, commands, clientsMade: () => made };
  }

  it('fetches a two-step provider\'s text parts once each, with no batch of them first', async () => {
    const { mgr, account, commands } = serve('imap.gmail.com', alternative, { '1': 'hello', '2': '<p>hello</p>' });
    const body = await mgr.fetchMessageBody(account, 42, 'INBOX');
    expect(body).toMatchObject({ text: 'hello', html: '<p>hello</p>' });
    expect(commands).toEqual(['BODYSTRUCTURE', '1', '2']);
  });

  it('fetches a single-part message in two commands', async () => {
    const { mgr, account, commands } = serve('imap.gmail.com', { part: '1', type: 'text/plain', encoding: '7bit', parameters: { charset: 'utf-8' } }, { '1': 'just text' });
    expect((await mgr.fetchMessageBody(account, 42, 'INBOX')).text).toBe('just text');
    expect(commands).toEqual(['BODYSTRUCTURE', '1']);
  });

  it('still batches inline images, and fetches the text parts alone', async () => {
    const { mgr, account, commands } = serve('imap.gmail.com', {
      type: 'multipart/related',
      childNodes: [
        { part: '1', type: 'text/html', encoding: '7bit', parameters: { charset: 'utf-8' } },
        { part: '2', type: 'image/png', encoding: 'base64', id: '<logo@x>', size: 12, disposition: 'inline', dispositionParameters: { filename: 'logo.png' } },
      ],
    }, { '1': '<img src="cid:logo@x">', '2': 'iVBORw0KGgo=' });
    const body = await mgr.fetchMessageBody(account, 42, 'INBOX');
    expect(body.html).toBe('<img src="data:image/png;base64,iVBORw0KGgo=">');
    expect(commands).toEqual(['BODYSTRUCTURE', '2', '1']);
  });

  it('falls back to the batched value of a text part the server answers alone with nothing', async () => {
    const { mgr, account, commands } = serve('imap.gmail.com', alternative, { '1': 'hello', '2': '<p>hello</p>' }, { answersAlone: ['1'] });
    const body = await mgr.fetchMessageBody(account, 42, 'INBOX');
    expect(body).toMatchObject({ text: 'hello', html: '<p>hello</p>' });
    expect(commands).toEqual(['BODYSTRUCTURE', '1', '2', '1 2']);
  });

  it('keeps the value a text part\'s own fetch brought over the batched one', async () => {
    // The batch answers part 1 garbled, as the servers the per-part fetch is there for do.
    const { mgr, account } = serve('imap.gmail.com', alternative, { '1': 'hello', '2': '<p>hello</p>' }, { answersAlone: ['1'], batched: { '1': '--boundary=_x hello=3D' } });
    const body = await mgr.fetchMessageBody(account, 42, 'INBOX');
    expect(body).toMatchObject({ text: 'hello', html: '<p>hello</p>' });
  });

  it('leaves a speculative provider\'s single round trip as it was', async () => {
    const { mgr, account, commands } = serve('imap.example.test', alternative, { '1': 'hello', '2': '<p>hello</p>' });
    const body = await mgr.fetchMessageBody(account, 42, 'INBOX');
    expect(body).toMatchObject({ text: 'hello', html: '<p>hello</p>' });
    expect(commands[0].startsWith('BODYSTRUCTURE 1 1.1')).toBe(true);
    expect(commands.slice(1)).toEqual(['1', '2']);
  });

  it('never returns a body with a text part missing: a drop after part 1 retries the whole body', async () => {
    const { mgr, account, commands, clientsMade } = serve('imap.gmail.com', alternative, { '1': 'hello', '2': '<p>hello</p>' },
      { fails: (command, client) => client === 0 && command === '2', drops: true });
    const body = await mgr.fetchMessageBody(account, 42, 'INBOX');
    // Not the plain text alone, which the route would store and show for good.
    expect(body).toMatchObject({ text: 'hello', html: '<p>hello</p>' });
    expect(commands).toEqual(['BODYSTRUCTURE', '1', '2', '1 2', 'BODYSTRUCTURE', '1', '2']);
    expect(clientsMade()).toBe(2);
  });

  it('fails rather than return a partial body when the retry drops too', async () => {
    const { mgr, account } = serve('imap.gmail.com', alternative, { '1': 'hello', '2': '<p>hello</p>' },
      { fails: command => command === '2', drops: true });
    await expect(mgr.fetchMessageBody(account, 42, 'INBOX')).rejects.toThrow(/ECONNRESET/);
  });

  it('fails over to a fresh login when no text part arrived and the fallback throws', async () => {
    const { mgr, account, commands, clientsMade } = serve('imap.gmail.com', alternative, { '1': 'hello', '2': '<p>hello</p>' },
      { fails: (command, client) => client === 0 && command === '1', drops: true });
    const body = await mgr.fetchMessageBody(account, 42, 'INBOX');
    expect(body).toMatchObject({ text: 'hello', html: '<p>hello</p>' });
    expect(clientsMade()).toBe(2);
    expect(commands).toEqual(['BODYSTRUCTURE', '1', '2', '1 2', 'BODYSTRUCTURE', '1', '2']);
  });

  it('takes the batched value of a text part whose own fetch threw', async () => {
    const { mgr, account, commands } = serve('imap.gmail.com', alternative, { '1': 'hello', '2': '<p>hello</p>' },
      { fails: command => command === '2' });
    const body = await mgr.fetchMessageBody(account, 42, 'INBOX');
    expect(body).toMatchObject({ text: 'hello', html: '<p>hello</p>' });
    expect(commands).toEqual(['BODYSTRUCTURE', '1', '2', '1 2']);
  });

  it('falls back to two steps when a speculative fetch is refused, with no batch of text parts', async () => {
    const { mgr, account, commands } = serve('imap.example.test', alternative, { '1': 'hello', '2': '<p>hello</p>' },
      { fails: command => command.startsWith('BODYSTRUCTURE ') });
    const body = await mgr.fetchMessageBody(account, 42, 'INBOX');
    expect(body).toMatchObject({ text: 'hello', html: '<p>hello</p>' });
    expect(commands.slice(1)).toEqual(['BODYSTRUCTURE', '1', '2']);
  });

  it('falls back to two steps when a speculative fetch is answered OK with no message (#935)', async () => {
    const { mgr, account, commands, clientsMade } = serve('imap.example.test', alternative, { '1': 'hello', '2': '<p>hello</p>' },
      { silent: command => command.startsWith('BODYSTRUCTURE ') });
    const body = await mgr.fetchMessageBody(account, 42, 'INBOX');
    expect(body).toMatchObject({ text: 'hello', html: '<p>hello</p>' });
    expect(commands.slice(1)).toEqual(['BODYSTRUCTURE', '1', '2']);
    expect(clientsMade()).toBe(1); // the guess was the problem, not the connection
  });

  it('still reports a message the server has nowhere as missing, after one fresh login', async () => {
    const { mgr, account, commands, clientsMade } = serve('imap.example.test', alternative, { '1': 'hello', '2': '<p>hello</p>' },
      { silent: () => true });
    const body = await mgr.fetchMessageBody(account, 42, 'INBOX');
    expect(body).toEqual({ html: null, text: null, attachments: [] });
    expect(clientsMade()).toBe(2);
    expect(commands.filter(c => c === 'BODYSTRUCTURE')).toHaveLength(2);
  });

  it('fetches nested text parts on their own', async () => {
    const { mgr, account, commands } = serve('imap.gmail.com', {
      type: 'multipart/mixed',
      childNodes: [
        { type: 'multipart/alternative', part: '1', childNodes: [
          { part: '1.1', type: 'text/plain', encoding: '7bit', parameters: { charset: 'utf-8' } },
          { part: '1.2', type: 'text/html', encoding: '7bit', parameters: { charset: 'utf-8' } },
        ] },
        { part: '2', type: 'application/pdf', encoding: 'base64', size: 900, disposition: 'attachment', dispositionParameters: { filename: 'a.pdf' } },
      ],
    }, { '1.1': 'hello', '1.2': '<p>hello</p>' });
    const body = await mgr.fetchMessageBody(account, 42, 'INBOX');
    expect(body).toMatchObject({ text: 'hello', html: '<p>hello</p>' });
    expect(body.attachments.map(a => a.filename)).toEqual(['a.pdf']);
    expect(commands).toEqual(['BODYSTRUCTURE', '1.1', '1.2']);
  });

  it('does not fetch again a text part the structure says is empty', async () => {
    const empty = { ...alternative, childNodes: [{ ...alternative.childNodes[0], size: 0 }, { ...alternative.childNodes[1], size: 12 }] };
    const { mgr, account, commands } = serve('imap.gmail.com', empty, { '1': '', '2': '<p>hello</p>' });
    const body = await mgr.fetchMessageBody(account, 42, 'INBOX');
    expect(body.html).toBe('<p>hello</p>');
    expect(commands).toEqual(['BODYSTRUCTURE', '1', '2']);
  });
});

// #677: a body prefetch fetches from the mail server only when that cannot add to a provider's
// trouble or stand in a click's way.
describe('prefetchBodyVerdict', () => {
  let seq = 0;
  const manager = () => Object.assign(Object.create(ImapManager.prototype), { _connectCooldown: new Map(), _secondaryCooldown: new Map() });
  const acct = host => ({ ...baseAccount, id: `prefetch-gate-${++seq}`, user_id: 'u1', email_address: 'p@example.test', imap_host: host });

  it('allows Gmail and an ordinary server', () => {
    const m = manager();
    expect(m.prefetchBodyVerdict(acct('imap.gmail.com'))).toBe('yes');
    expect(m.prefetchBodyVerdict(acct('mail.example.test'))).toBe('yes');
  });

  it('says later while the secondary backoff or the connect cooldown is armed', () => {
    const m = manager();
    const a = acct('imap.gmail.com');
    m._secondaryCooldown.set(a.id, { until: Date.now() + 60_000, failures: 1 });
    expect(m.prefetchBodyVerdict(a)).toBe('later');
    const b = acct('imap.gmail.com');
    m._connectCooldown.set(b.id, { until: Date.now() + 60_000 });
    expect(m.prefetchBodyVerdict(b)).toBe('later');
    m._secondaryCooldown.set(a.id, { until: Date.now() - 1, failures: 1 });
    expect(m.prefetchBodyVerdict(a)).toBe('yes');
  });

  it('says never for a provider whose body fetches open a login of their own (PurelyMail)', () => {
    expect(manager().prefetchBodyVerdict(acct('imap.purelymail.com'))).toBe('never');
  });

  it('says never for a one-connection pool (Yahoo), even with that connection free', () => {
    const m = manager();
    expect(m.prefetchBodyVerdict(acct('imap.mail.yahoo.com'))).toBe('never');
  });
});

// What ends a backfill run without counting toward writing the message off: the server limiting
// us or in trouble. A dropped connection or a NO for that message counts.
describe('isServerLimitFailure', () => {
  it('knows the providers\' limit and trouble replies', () => {
    for (const reply of [
      'NO [LIMIT] UID FETCH Rate limit hit', 'NO [THROTTLED] Account exceeded command or bandwidth limits',
      'NO [OVERQUOTA] Account exceeded bandwidth limits', 'Too many simultaneous connections',
      'NO Request is throttled', 'NO [UNAVAILABLE] Temporary System Error', 'NO Temporary failure, try again',
      'NO [AUTHENTICATIONFAILED] Invalid credentials',
    ]) expect(isServerLimitFailure(reply), reply).toBe(true);
  });
  it('leaves message failures and dropped connections to count', () => {
    for (const reply of [
      'Some messages could not be FETCHed (Failure)', 'NO [SERVERBUG] Internal error occurred. Refer to server log for more information.',
      'Connection not available', 'Connection closed',
    ]) expect(isServerLimitFailure(reply), reply).toBe(false);
  });
});

describe('snippet indexer batches (#768)', () => {
  const plain = { type: 'text/plain' };
  const alternative = { type: 'multipart/alternative', childNodes: [{ part: '1', type: 'text/plain' }, { part: '2', type: 'text/html' }] };
  const mixed = { type: 'multipart/mixed', childNodes: [
    { part: '1', type: 'multipart/alternative', childNodes: [{ part: '1.1', type: 'text/plain' }, { part: '1.2', type: 'text/html' }] },
    { part: '2', type: 'application/pdf' },
  ] };

  // A server holding these messages. Strict, like Proton Mail Bridge's Gluon, fails the whole
  // FETCH when any requested part is missing from any message in it; otherwise it answers
  // with nothing for that part, as most servers do.
  const server = (structures, { strict = false, refuse = () => false, drop = false } = {}) => {
    const calls = [];
    const client = {
      fetch(range, items) {
        calls.push({ uids: range.split(',').map(Number), parts: items.bodyParts ?? null });
        const uids = range.split(',').map(Number);
        return (async function* () {
          if (drop) throw new Error('Connection not available');
          if (items.bodyParts && (refuse(items.bodyParts) || (strict && uids.some((uid) =>
            items.bodyParts.some((part) => !structureParts(structures[uid]).has(part)))))) {
            throw Object.assign(new Error('Command failed'), { responseStatus: 'NO', responseText: 'no such parts exists' });
          }
          for (const uid of uids) {
            const have = structureParts(structures[uid]);
            yield { uid, bodyStructure: structures[uid],
              ...(items.bodyParts ? { bodyParts: new Map(items.bodyParts.map((part) => [part, have.has(part) ? Buffer.from(`${uid}:${part}`) : null])) } : {}) };
          }
        })();
      },
    };
    return { client, calls };
  };
  const collect = () => { const seen = []; return { seen, onMessage: async (msg) => { seen.push(msg); } }; };

  it('numbers a single-part body 1 and lists every part of a multipart', () => {
    expect([...structureParts(plain)]).toEqual(['1']);
    expect([...structureParts(alternative)]).toEqual(['1', '2']);
    expect([...structureParts(mixed)].sort()).toEqual(['1', '1.1', '1.2', '2']);
    expect([...structureParts(undefined)]).toEqual(['1']);
  });

  it('asks once with the guessed parts where the server tolerates missing ones', async () => {
    const { client, calls } = server({ 1: plain, 2: mixed });
    const { seen, onMessage } = collect();
    expect(await fetchSnippetBatch(client, [1, 2], onMessage)).toBe(false);
    expect(calls).toHaveLength(1);
    expect(seen.map((m) => m.uid)).toEqual([1, 2]);
  });

  it('on a Bridge-style refusal reads the structure and asks each message only for parts it has', async () => {
    const { client, calls } = server({ 1: plain, 2: alternative, 3: plain, 4: mixed }, { strict: true });
    const { seen, onMessage } = collect();
    expect(await fetchSnippetBatch(client, [1, 2, 3, 4], onMessage)).toBe(true);
    expect(seen.map((m) => m.uid).sort()).toEqual([1, 2, 3, 4]);
    for (const msg of seen) {
      const have = structureParts(msg.bodyStructure);
      expect([...msg.bodyParts.keys()].every((part) => have.has(part)), `uid ${msg.uid}`).toBe(true);
      expect(msg.bodyParts.get('1')?.length, `uid ${msg.uid}`).toBeGreaterThan(0);
    }
    // The refused guess, one structure read, then one FETCH per distinct set of parts.
    expect(calls.map((c) => c.parts?.join(' ') ?? null)).toEqual([
      '1 1.1 1.2 2 2.1 2.2 1.1.1 1.2.1', null, '1', '1 2', '1 1.1 1.2 2',
    ]);
    expect(calls[2].uids).toEqual([1, 3]);
  });

  it('skips the guess once the account is known to refuse it', async () => {
    const { client, calls } = server({ 1: plain, 2: alternative }, { strict: true });
    const { seen, onMessage } = collect();
    expect(await fetchSnippetBatch(client, [1, 2], onMessage, { structureFirst: true })).toBe(false);
    expect(calls[0].parts).toBe(null);
    expect(seen.map((m) => m.uid).sort()).toEqual([1, 2]);
  });

  it('skips a set of parts the server still refuses instead of failing the batch', async () => {
    const { client } = server({ 1: plain, 2: alternative }, { strict: true, refuse: (parts) => parts.includes('2') });
    const { seen, onMessage } = collect();
    expect(await fetchSnippetBatch(client, [1, 2], onMessage)).toBe(true);
    expect(seen.map((m) => m.uid)).toEqual([1]);
  });

  it('still throws when the connection breaks, so the indexer reconnects', async () => {
    const { client } = server({ 1: plain }, { drop: true });
    await expect(fetchSnippetBatch(client, [1], async () => {})).rejects.toThrow('Connection not available');
    await expect(fetchSnippetBatch(client, [1], async () => {}, { structureFirst: true })).rejects.toThrow('Connection not available');
  });
});

describe('UIDVALIDITY purge notifications', () => {
  afterEach(() => vi.restoreAllMocks());
  it.each(['sync', 'backfill'])('%s reports returned thread keys after recounting the purged folder', async mode => {
    const acct = { ...baseAccount, id: `purge-${mode}`, user_id: 'fixture-user', enabled: true };
    const client = Object.assign(new EventEmitter(), {
      usable: true, connect: vi.fn().mockResolvedValue(), close: vi.fn(),
      noop: vi.fn().mockResolvedValue(), logout: vi.fn().mockResolvedValue(),
      mailbox: { exists: 1, uidValidity: 8n },
      getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }),
      search: vi.fn().mockResolvedValue([]), fetch: async function* () {},
    });
    ImapFlow.mockImplementation(function () { return client; });
    getConnectionPolicy.mockResolvedValue({ allowPrivateHosts: true, allowInsecureTls: true });
    resolveForConnection.mockResolvedValue({ host: '127.0.0.1', addresses: ['127.0.0.1'], servername: null });
    const order = [];
    query.mockReset().mockImplementation(async sql => {
      if (sql.includes('UPDATE folders f')) order.push('recount');
      if (sql.includes('FROM email_accounts')) return { rows: [acct] };
      if (sql.includes('COUNT(') || sql.includes('MAX(uid)')) return { rows: [{ n: '0', count: '0', max_uid: 0 }] };
      if (sql.includes('SELECT uid_validity')) return { rows: [{ uid_validity: '7' }] };
      if (sql.startsWith('DELETE FROM messages')) return { rowCount: 1, rows: [{ thread_key: 'removed' }] };
      return { rows: [], rowCount: 0 };
    });
    const hook = vi.spyOn(pluginRegistry, 'runHook').mockImplementation(async name => {
      if (name === 'messageRowsDeleted') order.push('hook');
      return [];
    });
    const mgr = new ImapManager({ clients: new Set() });
    clearInterval(mgr._folderStatusTimer);
    vi.spyOn(mgr, 'broadcast').mockImplementation(() => {});
    if (mode === 'sync') {
      vi.spyOn(mgr, 'backfillMessages').mockResolvedValue();
      try {
        await mgr.syncMessages(acct, client, 'Todo', 20, false);
      } finally {
        await new Promise(resolve => setImmediate(resolve));
      }
      expect(mgr.backfillMessages).toHaveBeenCalledOnce();
    } else await mgr.backfillMessages(acct, 'Todo');
    if (mode === 'sync') expect(order.slice(0, 2)).toEqual(['recount', 'hook']);
    expect(hook).toHaveBeenCalledWith('messageRowsDeleted', { account: acct, folder: 'Todo', threadKeys: ['removed'] });
    expect(query.mock.calls.find(([sql]) => sql.startsWith('DELETE FROM messages'))[0]).toContain('RETURNING thread_key');
  });
});


describe('providerProfile — Tencent and NetEase are STATUS-polled', () => {
  it.each([
    ['imap.qq.com'],
    ['imap.exmail.qq.com'],
    ['imap.126.com'],
    ['imap.163.com'],
    ['imap.yeah.net'],
  ])('detects status-polled for %s', host => {
    const profile = providerProfile(account(host));
    expect(profile).toBe(PROVIDERS.statusPolled);
    // IDLE is what hands the push channel to another session and never gives it back on
    // Tencent, and what NetEase answers with a NOOP loop that still claims idling.
    expect(profile.usesIdle).toBe(false);
    expect(profile.statusWatchMs).toBe(3000);
  });

  it.each([
    ['qq.example.org'],
    ['notqq.com'],
    ['imap.qq.co'],
    ['163.example.org'],
  ])('does not take %s for status-polled', host => {
    expect(providerProfile(account(host))).toBe(PROVIDERS.generic);
  });
});

describe('_startStatusWatcher — new mail over STATUS', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('polls the INBOX count and hands a growth to the sync tick', async () => {
    vi.useFakeTimers();
    const acct = { ...baseAccount, id: 'status-watch-1', user_id: 'user-1', email_address: 'me@example.test', imap_host: 'imap.qq.com' };
    let count = 10;
    const client = Object.assign(new EventEmitter(), {
      usable: true,
      connect: vi.fn().mockResolvedValue(),
      close: vi.fn(),
      logout: vi.fn().mockResolvedValue(),
      status: vi.fn(async () => ({ messages: count })),
    });
    ImapFlow.mockImplementation(function () { return client; });
    getConnectionPolicy.mockResolvedValue({ allowPrivateHosts: true, allowInsecureTls: true });
    resolveForConnection.mockResolvedValue({ host: '127.0.0.1', addresses: ['127.0.0.1'], servername: null });
    query.mockResolvedValue({ rows: [] });

    const mgr = new ImapManager({ clients: new Set() });
    clearInterval(mgr._folderStatusTimer);
    mgr.broadcast = vi.fn();
    mgr._syncTick = vi.fn().mockResolvedValue();
    try {
      mgr._startStatusWatcher(acct);
      await vi.advanceTimersByTimeAsync(1);
      expect(client.status).toHaveBeenCalledWith('INBOX', { messages: true });
      expect(mgr.broadcast).not.toHaveBeenCalled();

      count = 11;
      await vi.advanceTimersByTimeAsync(3000);
      expect(mgr.broadcast).toHaveBeenCalledWith(
        { type: 'exists_hint', accountId: acct.id, delta: 1 },
        acct.user_id
      );
      await vi.advanceTimersByTimeAsync(1);
      expect(mgr._syncTick).toHaveBeenCalledOnce();
    } finally {
      mgr._stopStatusWatcher(acct.id);
    }
  });

  it('leaves a poll-only account alone, since its tick already refreshes INBOX', () => {
    const acct = { ...baseAccount, id: 'status-watch-3', user_id: 'user-1', email_address: 'me@example.test', imap_host: 'imap.qq.com' };
    const mgr = new ImapManager({ clients: new Set() });
    clearInterval(mgr._folderStatusTimer);
    mgr._pollOnlyAccounts.add(acct.id);
    mgr._startStatusWatcher(acct);
    expect(mgr.statusWatchers.has(acct.id)).toBe(false);
  });

  it('stops polling once the account is disconnected', async () => {
    vi.useFakeTimers();
    const acct = { ...baseAccount, id: 'status-watch-2', user_id: 'user-1', email_address: 'me@example.test', imap_host: 'imap.126.com' };
    const client = Object.assign(new EventEmitter(), {
      usable: true,
      connect: vi.fn().mockResolvedValue(),
      close: vi.fn(),
      logout: vi.fn().mockResolvedValue(),
      status: vi.fn(async () => ({ messages: 5 })),
    });
    ImapFlow.mockImplementation(function () { return client; });
    getConnectionPolicy.mockResolvedValue({ allowPrivateHosts: true, allowInsecureTls: true });
    resolveForConnection.mockResolvedValue({ host: '127.0.0.1', addresses: ['127.0.0.1'], servername: null });
    query.mockResolvedValue({ rows: [] });

    const mgr = new ImapManager({ clients: new Set() });
    clearInterval(mgr._folderStatusTimer);
    mgr.broadcast = vi.fn();
    mgr._syncTick = vi.fn().mockResolvedValue();
    mgr._startStatusWatcher(acct);
    await vi.advanceTimersByTimeAsync(1);
    const polls = client.status.mock.calls.length;
    mgr._stopStatusWatcher(acct.id);
    expect(client.close).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10000);
    expect(client.status.mock.calls.length).toBe(polls);
  });
});
