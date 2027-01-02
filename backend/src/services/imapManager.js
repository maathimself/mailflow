import { notifyMessageRowsDeleted } from './messageRowsDeleted.js';
import { FolderStatusMonitor, checkpointFolderStatus } from './folderStatus.js';
import { extractImapError } from './imapError.js';
import { recordUnfetchable, suppressedUids, clearUnfetchable, hasRealGap, UNFETCHABLE_ATTEMPT_THRESHOLD, UNFETCHABLE_RETRY_AFTER_MS } from './unfetchableUids.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { ImapFlow } from 'imapflow';
import { query } from './db.js';
import { parseMessage, parseMailboxList, envelopeFromHeaders, snippetFromBody, detectBulkFromParsedHeaders, ALIAS_FORWARDER_HEADERS, parseHeadersInput, headersToRawString, decodeMimeWords, enrichParsedMetadata, renderCalendarInvite, MAX_HEADER_FIELD } from './messageParser.js';
import { capHeaderField, capSubject } from './headerField.js';
import { headerIds, searchReplyDraftUids, draftFolderPaths } from './replyDraftLookup.js';
import { classifyMessage, loadSocialDomains, getGlobalCategorizationEnabled } from './categorizer.js';
import { pluginRegistry } from '../plugins/registry.js';
import { createPluginMailFacade } from '../plugins/mailEngineFacade.js';
import { refreshMicrosoftToken, refreshGoogleToken } from '../routes/oauth.js';
import { classifyAccountError, clearRefreshFailure, noteFreshToken, noteRefreshFailure, refreshFailureFor } from './accountErrorCode.js';
import { sanitizeEmail } from './emailSanitizer.js';
import { settleCids } from '../utils/cidRefs.js';
import { logger } from './logger.js';
import { recordBroadcast, recordWarning, recordSyncSignal } from './diagnosticsRing.js';
import { decrypt } from './encryption.js';
import { notifyNewMail } from './notifyNewMail.js';
import { redactEmail } from '../utils/redact.js';
import { adjustFolderCounts, resolveSpamFolder } from '../utils/mailUtils.js';
import { getAccountAddresses } from './mailAccess.js';
import { resolveForConnection, createPinnedLookup } from './hostValidation.js';
import { getConnectionPolicy } from './connectionPolicy.js';
import { applyInboxRules, applyBlockList, newMailAlerts } from './inboxRules.js';
import { carryUpdate, hasCarries, rememberDroppedRows, takeCarry } from './movedRowCarry.js';
import { classifyAndTagMessage } from './spamPipeline.js';
import { generateVCard } from '../utils/vcard.js';
import { mimeToExtension, standardImageType, rasterImageTypeOfName, sniffImageType } from '../utils/inlineImages.js';
import { truncateFilename } from '../utils/contentDisposition.js';
import { BLOCK, WARN } from './attachmentExtensions.js';
import { randomBytes, randomUUID } from 'crypto';
import { PROVIDERS, providerProfile, untrustedUidExpunge } from './providers.js';
export { PROVIDERS, providerProfile, untrustedUidExpunge };


// Shorthand for log lines — keeps domain visible while masking the local part.
const logAccount = (account) => redactEmail(account?.email_address || '');

// Resolves the IMAP host for an account, applying server-level connection policy.
// Returns { resolved, policy } so callers can pass policy to makeClientCfg.
const resolveAccountHost = async (account) => {
  const policy = await getConnectionPolicy();
  const resolved = await resolveForConnection(account.imap_host, { allowPrivate: policy.allowPrivateHosts });
  return { resolved, policy };
};

// Race a promise against a timeout. On timeout the underlying promise keeps running (JS
// can't cancel it) but its result is ignored, so use this only for steps that hold no
// resource needing explicit teardown (token refresh, DNS resolution) — an abandoned
// pending promise is then harmless. Prevents a single hung network step from wedging a
// sequential loop whose re-entrancy guard would otherwise never reset.
async function raceTimeout(promise, ms, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timeout (${ms}ms)`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// Max concurrent connection ESTABLISHMENTS per provider host (#384). Every IMAP connect (persistent,
// reconnect, pool, backfill, poll-only, snippet) goes through connectImapClient, which holds one of
// these slots only for the duration of the handshake and frees it the instant connect resolves. So
// this smooths the startup/backfill burst — persistent connects + pool pre-warms + backfills all
// firing at once — that otherwise stampedes a provider like Gmail into "Connection not available"
// refusals, WITHOUT capping how many connections stay open (a long-lived IDLE connection frees its
// slot as soon as it's established). Keyed by host, so one provider's burst never starves another.
const CONNECT_CONCURRENCY_PER_HOST = 3;
const hostConnectSem = createKeyedSemaphore(CONNECT_CONCURRENCY_PER_HOST);

// imapflow, on a server without the NAMESPACE capability, takes the mailbox name in the answer to
// LIST "" "" as the personal namespace prefix, and then puts that prefix in front of every path it
// lists or opens. RFC 3501 (6.3.8) has that name empty for an empty reference, but some servers
// answer with a real mailbox: Northmail with its "Sent Items" (#846). Every folder became
// "Sent Items/<folder>" there, opening one failed with "Mailbox doesn't exist", and sent mail was
// not filed. A prefix a server does keep its mailboxes under (Courier-style "INBOX.", #427) stays:
// the prefix is dropped only when the server's own LIST, read without it, shows mailboxes outside
// it. Decided once per account per process; a server with NAMESPACE, or no prefix, costs nothing.
// Never fails the connection: on an error the prefix is left as imapflow set it.
const listPrefixVerdicts = new Map(); // accountId -> true (drop the prefix) | false (keep it)
export async function dropBogusListPrefix(client, accountId, verdicts = listPrefixVerdicts) {
  const ns = client?.namespace;
  if (!ns?.prefix || client.capabilities?.has?.('NAMESPACE')) return false;
  const prefix = ns.prefix;
  let drop = verdicts.get(accountId);
  if (drop === undefined) {
    ns.prefix = '';
    try {
      const listed = await raceTimeout(client.list(), 15000, 'namespace prefix check');
      drop = listed.some(mb => mb.path !== 'INBOX' && !String(mb.pathAsListed ?? mb.path).startsWith(prefix));
      verdicts.set(accountId, drop);
    } catch {
      drop = false;
    }
    if (drop) console.warn(`IMAP: ignoring the namespace prefix "${prefix}" imapflow read from LIST "" "" (no NAMESPACE): the server lists its mailboxes outside it`);
  }
  ns.prefix = drop ? '' : prefix;
  return drop;
}

// Connect a fresh ImapFlow client, with an IPv4 fallback for broken IPv6 (#382). autoSelectFamily
// (set in makeClientCfg) already races the TCP connect and recovers when a family's TCP handshake
// is dead or hangs — but it commits to whichever family wins the TCP race, so an IPv6 path that
// COMPLETES the TCP handshake and then STALLS the TLS handshake (broken PMTU / filtered ICMPv6)
// hangs to the timeout with no recovery. When the first attempt times out on a genuinely dual-stack
// host, retry once forcing IPv4-only, which sidesteps the stalled IPv6 handshake. Only a timeout
// triggers the retry — refusals / auth / cert errors are not a family problem, so they propagate
// unchanged. Returns a connected client the caller owns (it attaches its own 'close'/idle listeners).
async function connectImapClient(account, resolved, cfgOpts, timeoutMs, label) {
  const host = (account.imap_host || '').toLowerCase();
  let sawRefusal = false; // a provider refusal ('Connection not available' etc.) fired mid-attempt
  const attempt = async (res, tag) => {
    const client = new ImapFlow(makeClientCfg(account, res, cfgOpts));
    if (untrustedUidExpunge(account)) client.mfUntrustedUidExpunge = true;
    // Set immediately before we deliberately tear this client down, so the 'error' the
    // close itself emits is not reported as a failure. Abandoning a stalled attempt is the
    // recovery path (#382), not a fault: logging it as `IMAP error … Connection not
    // available` made routine IPv6→IPv4 failover look like an outage and inflated both the
    // log noise and the imap_error warning count that the diagnostics report surfaces.
    let abandoned = false;
    // #360: an 'error' emitted during the handshake with no listener is unhandled and crashes the
    // process. Attach one that outlives connect; a caller adding its own later just logs alongside.
    client.on('error', (err) => {
      // Refusal detection stays unconditional: it drives the caller's backoff decision and
      // must observe a refusal that arrives while we are tearing the attempt down.
      // extractImapError for the same reason as every other refusal check: a bare
      // 'Command failed' hides the LIMIT / too-many-connections text this needs to see.
      if (isConnectionRefusal(extractImapError(err))) sawRefusal = true;
      if (abandoned) return;
      // A pooled session no one holds, closed by imapflow's socketTimeout after five quiet
      // minutes with no mailbox selected, is the pool shrinking back after a burst (see
      // guardPoolLease), not a fault. It was logged as `IMAP error … Socket timeout` about five
      // minutes after every start on providers that pre-warm a session (iCloud, Outlook). A
      // timeout during a lease, or with a command still waiting on its reply (imapflow's
      // currentRequest, an internal that imapPoolStall.test.js pins), is a stall and is still
      // reported.
      if (err?.code === 'ETIMEOUT' && !client.currentRequest && client.mfPooledIdle?.()) return;
      recordWarning('imap_error', account?.id);
      console.error(`IMAP error for ${logAccount(account)}:`, extractImapError(err));
    });
    // Admission control (#384): cap concurrent connection establishment per host so a startup /
    // backfill burst can't stampede the provider into refusals. Held only for the handshake and
    // released the instant connect resolves, so it bounds the open RATE, not open connections.
    await hostConnectSem.acquire(host);
    try {
      await raceTimeout(client.connect(), timeoutMs, tag);
    } catch (err) {
      // close() (not logout()): forcefully destroys the socket and aborts the still-pending
      // connect left running by the race timeout — a graceful logout could itself hang on a
      // wedged/half-open connection (the exact failure we're recovering from).
      abandoned = true;
      try { client.close(); } catch { /* already closed */ }
      throw err;
    } finally {
      hostConnectSem.release(host);
    }
    // After the slot is released: on the rare server it applies to, this lists every folder (#846).
    await dropBogusListPrefix(client, account?.id);
    return client;
  };
  try {
    return await attempt(resolved, label);
  } catch (err) {
    // Skip the IPv4 fallback when the provider REFUSED (a connection-limit / throttle, not an IPv6
    // stall): a second attempt just piles on pressure and doubles the delay — let the refusal
    // propagate so the caller's cooldown backs off (#384). Otherwise retry IPv4-only for a wedged
    // IPv6 TLS handshake (#382).
    if (!shouldRetryIPv4(err?.message, resolved.addresses, sawRefusal)) throw err;
    const v4 = resolved.addresses.filter(a => !a.includes(':'));
    console.warn(`IMAP connect stalled for ${logAccount(account)} (${label}); retrying IPv4-only`);
    const v4Resolved = { ...resolved, addresses: v4, host: v4[0], lookup: createPinnedLookup(v4) };
    return await attempt(v4Resolved, `${label} IPv4-retry`);
  }
}

// Decide whether a failed connect should be retried IPv4-only: only when it was a TIMEOUT (a stall
// a family switch can bypass — not an auth / cert error, which IPv4 won't help) AND the host is
// genuinely dual-stack (both families resolved, so a wedged IPv6 handshake is the plausible cause
// and there is a v4 address to fall back to) AND the provider did not REFUSE during the attempt.
// A refusal ('Connection not available' / throttle) means the host is at its limit — a second
// attempt just piles on pressure and doubles the delay, so back off instead (#384). Pure. (#382)
export function shouldRetryIPv4(errMessage, addresses, sawRefusal = false) {
  if (sawRefusal) return false;
  const addrs = addresses || [];
  const v4 = addrs.filter(a => !a.includes(':')); // IPv6 literals always contain a colon
  return /timeout/i.test(String(errMessage || '')) && v4.length > 0 && v4.length !== addrs.length;
}

// A per-key counting semaphore: at most `limit` holders per key run concurrently; the rest
// await FIFO until a holder releases. Used to cap concurrent IMAP backfills per provider
// host so a user with many accounts on one provider doesn't open a backfill connection for
// every account at once (which trips per-IP/per-account connection limits, bans, locks).
// Every acquire() MUST be paired with exactly one release(key) in a finally.
export function createKeyedSemaphore(limit) {
  const slots = new Map(); // key -> { active: number, waiters: (() => void)[] }
  return {
    async acquire(key, { timeoutMs = 0 } = {}) {
      let s = slots.get(key);
      if (!s) { s = { active: 0, waiters: [] }; slots.set(key, s); }
      if (s.active < limit) { s.active++; return; }
      // At capacity — wait to be handed a slot by a future release (active is not
      // incremented here; release hands its own slot over without changing the count).
      await new Promise((resolve, reject) => {
        let timer;
        const granted = () => { clearTimeout(timer); resolve(); };
        s.waiters.push(granted);
        if (timeoutMs > 0) timer = setTimeout(() => {
          const index = s.waiters.indexOf(granted);
          if (index < 0) return;
          s.waiters.splice(index, 1);
          reject(new Error('Background connection admission timed out'));
        }, timeoutMs);
      });
    },
    release(key) {
      const s = slots.get(key);
      if (!s) return;
      const next = s.waiters.shift();
      if (next) {
        next(); // hand this slot directly to the next waiter — active count unchanged
      } else {
        s.active = Math.max(0, s.active - 1);
        if (s.active === 0) slots.delete(key); // no holders, no waiters — drop the entry
      }
    },
    activeCount(key) { return slots.get(key)?.active || 0; },
    waitingCount(key) { return slots.get(key)?.waiters.length || 0; },
  };
}

// Max concurrent BACKGROUND IMAP connections per provider host — shared by full backfills and
// the snippet indexer. Small so a many-account-on-one-provider user stays well under the
// provider's per-user/per-IP connection limit: background catch-up connections across every
// account on one host draw from this single per-host budget instead of each account opening its
// own and tripping the limit (Dovecot's mail_max_userip_connections defaults to 10). Live sync
// (IDLE + the periodic interval) is separate and always flows. Keyed by host, so other
// providers/accounts are unaffected. See _bgConnSem.
const BACKGROUND_CONN_MAX_PER_HOST = 2;

// Concurrent auto-moves (spamPipeline's move to the spam folder) allowed per account.
//
// The classification itself is cheap and stays concurrent; only the IMAP move is queued. A move
// goes through the pooled connection, and a burst of classifications used to fan out that many
// concurrent moves and fresh logins on a single account — the connection-storm pattern providers
// throttle accounts for. Bursts are real: an ingest pass classifies up to 100 new messages at
// once on the folder-status/reindex-driven paths. Serializing per account keeps at most one
// auto-move in flight, with the rest queued FIFO on the same connection budget the user's own
// work uses. PR review, 2026-09-15.
//
// The fan-out this describes is gone as of #474: a full pool now queues rather than opening a
// connection per waiter. This limit stays regardless. It bounds the QUEUE as well as the
// sockets, so a 100-message classification burst cannot occupy every pooled connection and
// starve the reader's own clicks behind it.
const AUTO_MOVE_MAX_CONCURRENT_PER_ACCOUNT = 1;

// How long a queued auto-move waits for its per-account slot before giving up. The verdict is
// already persisted by then, so a timeout only means "tagged, not moved" — the message keeps its
// badge and stays where it is rather than the queue growing without bound behind a stuck move.
const AUTO_MOVE_QUEUE_TIMEOUT_MS = 120 * 1000;

// Consecutive recoverable failures before an account is shown as broken in the UI.
//
// A provider that refuses a connection and accepts one again moments later does not need the
// user to do anything, so it must not paint their account red. Measured against a provider that
// refuses roughly every six minutes: 104 of 104 refusals recovered, median 45s, and the refusal
// counter never once reached 2. Reporting each one left that account displaying a connection
// error 10-15% of the time, permanently, for a condition that always healed itself.
//
// 2 is deliberately the smallest value that achieves this. A second consecutive refusal means
// the first backoff has already elapsed without success, which is a real outage rather than
// routine provider pushback, and it surfaces within about a minute.
const ACCOUNT_ERROR_MIN_STREAK = 2;

// Connection-refusal cooldown. When a provider refuses a NEW connection (per-IP/per-account
// limit, "try again later", temporary lock, throttling), back that account off with growing
// delay instead of retrying it every health-check tick — repeated refusals are exactly what
// escalate a provider to IP bans / account locks. Cleared the moment the account connects.
const CONNECT_COOLDOWN_BASE_MS = 30 * 1000;      // first refusal ≈ 30s
const CONNECT_COOLDOWN_MAX_MS = 15 * 60 * 1000;  // capped at 15 min

// True when an IMAP error looks like a connection-limit / throttle / temporary refusal —
// the class of failure that should back off rather than retry hard. Deliberately broad on
// the safe side: a false positive only means a ~30s backoff, never data loss.
//
// Includes connect-establishment timeouts ("… connect timeout (30000ms)"): a login that
// can't even open a socket in 30s is the silent shape a connection-limited provider takes
// (e.g. two PurelyMail accounts on one IP whose 10s fresh-login polls saturate its per-IP
// limit). Without this, those bare timeouts skip the backoff and the poll keeps hammering.
// A mid-operation "Socket timeout" is deliberately NOT matched — it isn't specific to a
// connection limit and can fire on ordinary slow responses, where a backoff would only
// delay recovery.
// Consecutive body-prefetch failures tolerated before abandoning the run. Matches the
// snippet indexer's threshold, for the same reason: two failures can be one bad message,
// three in a row means the provider or the connection is the problem.
export const PREFETCH_MAX_CONSECUTIVE_ERRORS = 3;

export function isConnectionRefusal(detail) {
  // \[LIMIT\] is RFC 9051's response code for "ran up against an implementation limit".
  // It is generic rather than connection-specific, but backing off is the right answer to
  // any of them. Yahoo answers a connection burst with `NO [LIMIT] ... Rate limit hit`
  // (Mozilla bug 1727971), which is the shape reported in #474.
  //
  // Note this is only reachable because extractImapError now surfaces the server's text:
  // while every refusal was flattened to "Command failed", nothing here ever matched and
  // no cooldown was ever armed against a provider that was actively refusing us.
  return /\[LIMIT\]|connection not available|too many|maximum number|number of connections|rate.?limit|temporarily|try again|connection limit|over quota|throttl|connect timeout/i.test(String(detail || ''));
}

// A FETCH failure that is the server limiting us or having trouble, not the message the FETCH
// named: throttling, a rate or connection limit, a quota, a rejected login, a temporary failure
// ([UNAVAILABLE], RFC 5530). A dropped connection is not one: the
// backfill logs in again before each retry, so a FETCH of one UID that keeps dropping a fresh,
// working connection is that message (Dovecot's default for a corrupt one, imap_fetch_failure
// disconnect-immediately, closes the connection without a tagged NO).
export function isServerLimitFailure(detail) {
  return isAuthFailure(detail)
    || /\[LIMIT\]|\[UNAVAILABLE\]|throttl|rate.?limit|too many|maximum number|number of connections|connection limit|over ?quota|bandwidth|temporar|try again/i.test(String(detail || ''));
}

// Stamp an account's last successful sync. Shared by both exits of syncMessages so they cannot
// drift: a folder that turned out to be empty is still a SUCCESSFUL sync and must be stamped.
// Without this a brand-new account that has never received mail keeps last_sync = NULL forever,
// indistinguishable from one that has never synced at all — the diagnostics report shows
// lastSyncAgeSeconds: null for both, and any staleness alerting built on it false-positives.
export async function stampLastSync(accountId) {
  await query('UPDATE email_accounts SET last_sync = NOW() WHERE id = $1', [accountId]);
}

// Exponential backoff for consecutive connection refusals: 30s, 60s, 120s, 240s, 480s, …
// capped at CONNECT_COOLDOWN_MAX_MS.
// A wrong password does not fix itself. The refusal backoff tops out at 15 minutes, which
// is right for a provider that is merely busy, but for bad credentials it means retrying
// forever: a dev Yahoo account logged 627 failed logins in 16 hours, one every 92 seconds.
// That is how a client gets an account locked or an IP flagged, and it is the same provider
// class of misbehavior as the connection storms in #474.
//
// So auth failures get their own, much longer ladder: 5m, 10m, 20m ... capped at 6 hours.
// Sixteen hours of a wrong password becomes about ten attempts instead of six hundred.
const AUTH_COOLDOWN_BASE_MS = 5 * 60 * 1000;
const AUTH_COOLDOWN_MAX_MS = 6 * 60 * 60 * 1000;

export function authCooldownMs(failures) {
  // Guarded: a non-finite count would yield NaN, and `Date.now() < NaN` is false, so the
  // cooldown would silently never apply — reinstating the retry storm this exists to stop.
  const n = Number.isFinite(failures) ? Math.max(1, failures) : 1;
  return Math.min(AUTH_COOLDOWN_BASE_MS * (2 ** Math.min(n - 1, 10)), AUTH_COOLDOWN_MAX_MS);
}

// Credentials the server actively rejected, as opposed to a connection it would not give us.
// RFC 3501/9051 AUTHENTICATIONFAILED is the structured form; the rest are what real servers
// send instead. Deliberately narrow: anything not clearly about credentials should keep the
// short refusal backoff so a transient fault still recovers in seconds.
// An auth failure for backoff purposes: the server rejected the credentials, or this is an OAuth
// account whose token refresh is known to have failed for good, so retrying the stale token
// every tick cannot work. Signing in again clears both the backoff and the remembered failure.
//
// Only a dead grant counts (oauth_reauth). An app the provider rejects (oauth_app_config: an
// expired or rotated secret, a disabled app) is the instance's problem, fixed by an admin, and
// keeps the short retry so accounts recover as soon as the app is fixed.
export function isAuthFailureFor(account, detail) {
  return isAuthFailure(detail) || (!!account?.oauth_provider && refreshFailureFor(account.id)?.code === 'oauth_reauth');
}

export function isAuthFailure(detail) {
  return /\[AUTHENTICATIONFAILED\]|authentication failed|invalid credentials|invalid (?:user|login|password)|login failed|password incorrect|\[AUTHORIZATIONFAILED\]/i
    .test(String(detail || ''));
}

export function connectCooldownMs(failures) {
  const n = Math.max(1, failures);
  return Math.min(CONNECT_COOLDOWN_BASE_MS * (2 ** Math.min(n - 1, 5)), CONNECT_COOLDOWN_MAX_MS);
}

// ── Per-host persistent-connection budget (#379 Phase 2) ─────────────────────────────────────
// Every enabled account otherwise holds one always-on IDLE connection, so N accounts on one
// provider host = N simultaneous connections — which blows a per-user/per-IP limit (Dovecot's
// mail_max_userip_connections defaults to 10) when many family/work accounts live on one server.
// When a finite cap is configured, the first `cap` accounts on a host (in a STABLE order) keep a
// persistent connection and the rest run "poll-only": no IDLE, just a periodic fresh
// open→sync→close, the way Apple Mail/Thunderbird demote secondary accounts. Default is unlimited
// (today's behavior, zero regression); a cap only takes effect when an operator sets one.

// Parse a cap from config: a positive integer caps; 0, negative, empty, or non-numeric = unlimited.
export function parsePersistentCap(raw) {
  const n = Number.parseInt(raw, 10);
  return Number.isInteger(n) && n > 0 ? n : Infinity;
}

// The tighter of the global env cap and any provider-profile cap; Infinity (unlimited) when neither
// is set. Pure given its inputs.
export function resolvePersistentCap(envCap, profileCap) {
  return Math.min(
    Number.isFinite(envCap) && envCap > 0 ? envCap : Infinity,
    Number.isFinite(profileCap) && profileCap > 0 ? profileCap : Infinity,
  );
}

// Whether an account keeps a persistent connection, given the host's accounts in a STABLE order
// (created_at, then id) and the cap: the first `cap` hold IDLE, the rest go poll-only. An account
// absent from the list defaults to eligible (fail-safe to today's behavior). Pure.
export function persistentEligible(orderedHostAccountIds, accountId, cap) {
  if (!Number.isFinite(cap) || cap <= 0) return true;
  const rank = orderedHostAccountIds.indexOf(accountId);
  return rank === -1 ? true : rank < cap;
}

// Global env default, parsed once at load. A provider profile MAY override per host via
// `maxPersistentPerHost` (none do by default, so no provider is capped unless an operator opts in).
const PERSISTENT_CAP_ENV = parsePersistentCap(process.env.IMAP_MAX_PERSISTENT_PER_HOST);

// Decide a folder's sync fetch strategy from its CONDSTORE modseq state. Pure and total so
// it can be exhaustively unit-tested — it is the load-bearing correctness decision for delta
// sync. A nonempty server mailbox with no local UID is an incomplete cache whose modseq
// watermark must never be trusted: the delta path only applies flag updates and cannot insert
// missing rows. A delta may then advance the watermark without inserting them, and a later
// unchanged plan skips every fetch, leaving the message stranded. That state must take the
// metadata-capable full path. Returns one of:
//   'unchanged' — server HIGHESTMODSEQ equals our stored watermark: nothing changed, skip fetch.
//   'delta'     — modseq advanced with a populated local cache: apply changed flags since the
//                 watermark while the separate UID phase inserts new messages.
//   'full'      — no usable baseline (first sync, UIDVALIDITY reset, or a server without
//                 CONDSTORE), or an incomplete cache: run the metadata-capable sequence phase
//                 and re-seed.
// modseq values are 64-bit unsigned and only comparable within one UIDVALIDITY epoch — inputs
// may be BigInt, decimal string, or null; comparison is done in BigInt to avoid Number()
// precision loss above 2^53. NEVER compare these as JS Numbers.
export function planModseqSync({ storedModseq, serverModseq, uidValidityChanged, maxKnownUid, serverExists }) {
  if (maxKnownUid === 0 && serverExists > 0) return 'full';
  if (uidValidityChanged) return 'full';    // epoch reset — the stored modseq is meaningless now
  if (serverModseq == null) return 'full';  // server didn't advertise CONDSTORE HIGHESTMODSEQ
  if (storedModseq == null) return 'full';  // no baseline yet — full sync seeds the watermark
  return BigInt(storedModseq) === BigInt(serverModseq) ? 'unchanged' : 'delta';
}

// How the folder integrity pass should get flag state.
//
// The pass exists to verify MEMBERSHIP: which UIDs the server holds, so a gap can be
// backfilled and a vanished message can be dropped from the cache. It also refreshed
// read/starred state by fetching flags for every message in the folder, and that is what
// made it impossible on a large mailbox. Measured against a 34,159 message PurelyMail
// INBOX: UID SEARCH returns the whole membership in 11.5s, while FETCH 1:* of flags needs
// about 13.5 minutes. The budget is 60s, so that folder's integrity had never once been
// verified, and every attempt spent a full minute of real FETCH load before discarding it.
//
// Membership is now taken from SEARCH alone, which is both cheaper and sufficient. Flags
// are collected only when they can be had cheaply:
//
//   'changedsince' — CONDSTORE with a baseline: fetch only what changed. 3.1s on the same
//                    mailbox, versus 13.5 minutes for all of it.
//   'unchanged'    — the server's modseq matches our checkpoint; nothing to fetch.
//   'full'         — no CONDSTORE, or no baseline yet. Run it under its own sub-budget so a
//                    slow server degrades to 'skip' rather than failing the whole pass.
//   'skip'         — too expensive to be worth it. Membership is still verified, and the
//                    ordinary sync path owns flag freshness: syncMessages runs its own
//                    modseq-aware flag scan every tick. Skipping here loses nothing that is
//                    not already covered, and is far better than verifying nothing at all.
export function planIntegrityFlagScan({ condstore, storedModseq, serverModseq, exists, cheapScanMax = 2000 }) {
  if (!exists) return 'unchanged';                       // empty folder: nothing to fetch
  if (condstore && serverModseq != null && storedModseq != null) {
    return BigInt(storedModseq) === BigInt(serverModseq) ? 'unchanged' : 'changedsince';
  }
  // No usable baseline. Affordable folders get a real scan; large ones are left to the
  // ordinary sync path rather than spending the integrity budget on them.
  return exists <= cheapScanMax ? 'full' : 'skip';
}

// Body parts that cover ~99% of real-world email structures (used for full body caching)
const BODY_PREFETCH_PARTS = ['1', '1.1', '1.2', '2', '2.1', '2.2', '1.1.1', '1.2.1'];

// The part numbers a message's BODYSTRUCTURE lists. imapflow numbers a multipart's children
// "1", "2", "1.1" and so on; a single-part message carries no number in the tree, and its
// body is part 1.
export function structureParts(structure) {
  const parts = new Set();
  const walk = (node) => {
    if (!node) return;
    if (node.part) parts.add(node.part);
    for (const child of node.childNodes || []) walk(child);
  };
  walk(structure);
  if (!parts.size) parts.add('1');
  return parts;
}

// The server answered the command with NO or BAD: it refused it, and the connection is fine.
const isServerRejection = (err) => err?.responseStatus === 'NO' || err?.responseStatus === 'BAD';

// Fetches one snippet-indexer batch, handing each message to onMessage.
//
// The one-round-trip form asks every message for the same guessed parts. Servers return
// nothing for a part a message lacks, except Proton Mail Bridge, which fails the whole FETCH
// with "no such parts exists" (#768), so the same batch was retried forever. On that refusal,
// and from the start when structureFirst is set, this reads each message's structure and asks
// only for the parts it has, one FETCH per distinct set of parts. Anything the server still
// refuses is skipped: those messages get no snippet and are marked attempted like any other,
// so a batch can never repeat. A broken connection still throws.
//
// Returns true when the guessed form was refused, so the caller can skip it from then on.
export async function fetchSnippetBatch(client, uids, onMessage, { structureFirst = false } = {}) {
  const items = { uid: true, envelope: true, bodyStructure: true };
  if (!structureFirst) {
    try {
      for await (const msg of client.fetch(uids.join(','), { ...items, bodyParts: BODY_PREFETCH_PARTS }, { uid: true })) {
        await onMessage(msg);
      }
      return false;
    } catch (err) {
      if (!isServerRejection(err)) throw err;
    }
  }
  const groups = new Map();
  try {
    for await (const msg of client.fetch(uids.join(','), { uid: true, bodyStructure: true }, { uid: true })) {
      const have = structureParts(msg.bodyStructure);
      const parts = BODY_PREFETCH_PARTS.filter((part) => have.has(part));
      const key = parts.join(' ');
      if (!groups.has(key)) groups.set(key, { parts, uids: [] });
      groups.get(key).uids.push(msg.uid);
    }
  } catch (err) {
    if (!isServerRejection(err)) throw err;
    return !structureFirst;
  }
  for (const { parts, uids: group } of groups.values()) {
    try {
      for await (const msg of client.fetch(group.join(','), { ...items, bodyParts: parts }, { uid: true })) {
        await onMessage(msg);
      }
    } catch (err) {
      if (!isServerRejection(err)) throw err;
    }
  }
  return !structureFirst;
}

// Every cid: reference receives a full copy of its image, so a small message pointing at one
// inline part thousands of times would build a body of hundreds of MB. The first reference to
// each image is always embedded; repeats share this many characters of data: URI per message,
// and the ones past it are left as cid:.
export const INLINE_IMAGE_REPEAT_BUDGET = 4 * 1024 * 1024;

// The flag-change scan in syncMessages gets its OWN budget, shorter than the whole-sync
// wall-clock. When a provider throttles the connection (iCloud right after a startup backfill
// burst), the flag scan crawls. A deferred delta scan simply retries next tick because its
// watermark was withheld and still lags the server's. A deferred full scan retries because
// planModseqSync's empty-cache guard depends only on maxKnownUid, not the watermark — but any
// rows the deferred scan did manage to insert before timing out raise maxKnownUid above zero,
// so the next tick already falls through to delta plus the UID phase's own catch-up rather than
// repeating the full scan. Either way the scan defers instead of burning the full sync budget
// and forcing a reconnect (which piles another connection onto the throttled account and feeds
// the churn), without losing mail or flag changes. The sentinel is resolved (not thrown) by the
// race so it is never confused with a real fetch error.
const FLAG_SCAN_TIMEOUT_MS = 20000;
const FLAG_SCAN_TIMED_OUT = Symbol('flagScanTimedOut');

// Teardown convention for the short-lived IMAP clients in this file: close(), not an
// awaited logout(). LOGOUT is a command, so it queues behind whatever wedged the transport
// and can hang indefinitely, and these paths release a _bgConnSem host slot or a sync guard
// only AFTER the teardown runs. One hung logout therefore stops background work for every
// account on that host, or stops a single account syncing, until the process restarts.
// _syncTick and withFreshLogin already did this; the rest of the file now matches.

// The flag scans ask for messages changed since a modseq (CHANGEDSINCE). A server that honors
// it answers with only those, so the scan covers the whole mailbox: a read or star set on another
// device on a months-old message is pulled like any other. Scanning only recent UIDs (as before)
// skipped those changes while the watermark moved past them, so they were never applied, and the
// unread count left behind kept the integrity pass re-running every cycle.
//
// iCloud advertises CONDSTORE but IGNORES changedSince and returns every message in the range, so
// for it the scans keep a recent UID window: with uid+flags that is a cheap fetch (~a second) per
// tick instead of the whole mailbox, at the cost of the old-mail gap there. Another server caught
// doing the same is windowed too, until the process restarts: a full-range scan that answers with
// nearly every message of a large mailbox, or runs past its budget, is a strike, and two in a row
// make the call. One alone may be a real mass change (mark all read elsewhere) or throttling, and
// an ordinary answer from a large folder in between clears it.
const DELTA_SCAN_UID_WINDOW = 5000;
const changedSinceIgnoredAccounts = new Set();
const changedSinceStrikes = new Map();

// The lowest UID a flag scan asks for, given the highest UID it needs to cover.
export function flagScanLowUid(account, topUid) {
  const windowed = providerProfile(account).ignoresChangedSince || changedSinceIgnoredAccounts.has(account.id);
  return windowed && topUid > DELTA_SCAN_UID_WINDOW ? topUid - DELTA_SCAN_UID_WINDOW + 1 : 1;
}

// Called after a full-range (lowUid 1) CHANGEDSINCE scan: `returned` records out of `exists`, or
// timedOut. A server that honors changedSince returns what changed, rarely most of a large
// mailbox; one that ignores it returns all of it, or is still fetching when the budget ends.
export function noteChangedSinceScan(account, { lowUid, returned = 0, exists = 0, timedOut = false }) {
  if (lowUid !== 1 || changedSinceIgnoredAccounts.has(account.id)) return;
  const answeredEverything = returned > DELTA_SCAN_UID_WINDOW && returned >= exists * 0.9;
  if (!answeredEverything && !(timedOut && exists > DELTA_SCAN_UID_WINDOW)) {
    // Only a large folder's ordinary answer clears a strike: a small folder's says nothing,
    // since a server that ignores changedSince answers it in full within the window anyway.
    if (!timedOut && exists > DELTA_SCAN_UID_WINDOW) changedSinceStrikes.delete(account.id);
    return;
  }
  const strikes = (changedSinceStrikes.get(account.id) || 0) + 1;
  if (strikes < 2) { changedSinceStrikes.set(account.id, strikes); return; }
  changedSinceStrikes.delete(account.id);
  changedSinceIgnoredAccounts.add(account.id);
  console.warn(`Flag scans for ${logAccount(account)} now cover the last ${DELTA_SCAN_UID_WINDOW} UIDs: the server ${timedOut ? 'did not finish a changedSince scan in time' : `answered changedSince with ${returned} of ${exists} messages`}, twice in a row`);
}

// For tests.
export function clearChangedSinceIgnored() {
  changedSinceIgnoredAccounts.clear();
  changedSinceStrikes.clear();
}

// How long (ms) user must be idle before background IMAP jobs (snippet indexer, folder
// body prefetch) resume after a live body fetch. Keeps click-time fetches snappy by
// deprioritising background traffic whenever the user is actively reading mail.
const QUIET_WINDOW_MS = 8000;

// Fallback cadence (ms) for a plugin-declared background sync tick that omits its own
// `sync.intervalMs`. Slower than the INBOX interval on purpose — a plugin's label folders
// (which is what these ticks refresh) change far less than INBOX. GTD declares 120000.
const DEFAULT_PLUGIN_SYNC_INTERVAL_MS = 120000;

// Default folder-structure sync cadence (LIST + folders-table upsert). Folders
// created/renamed in other clients otherwise only appear when a connection is
// re-established. User-configurable via the folderSyncInterval preference
// (seconds; 0 = never).
const DEFAULT_FOLDER_SYNC_INTERVAL_MS = 30 * 60 * 1000;

// Whether a periodic folder-structure sync is due. Time-based rather than
// tick-based because the sync-tick cadence is itself user-configurable.
// intervalMs 0 = never; a missing lastAt means the account has never synced
// its folder list on this timer, so it is due immediately.
export function folderSyncDue(intervalMs, lastAt, now = Date.now()) {
  return intervalMs > 0 && now - (lastAt || 0) >= intervalMs;
}

// Circuit-breaker backoff for the snippet indexer. When a run indexes nothing because
// the provider keeps refusing the extra connection (e.g. iCloud's cap on simultaneous
// IMAP connections per account), skip that account for an exponentially growing window
// instead of letting the 10-minute scheduler reopen competing connections every tick —
// which starves live click-time body fetches. Base 10 min, doubling, capped at 2 h;
// any real indexing progress clears the backoff so a recovered account resumes promptly.
const SNIPPET_BACKOFF_BASE_MS = 10 * 60 * 1000;
const SNIPPET_BACKOFF_MAX_MS = 2 * 60 * 60 * 1000;

// A connected account that hasn't completed a successful sync tick in this long is
// likely on a stale/half-open connection — the socket is alive so it passes the
// presence-only health check and never gets reconnected. Well above the max 120s sync
// interval so it only fires on a genuine stall. Logged for diagnosis; auto-recovery is
// deliberately deferred until the mechanism is confirmed from these logs.
const STALE_SYNC_WARN_MS = 5 * 60 * 1000;

// The fastest sync interval the settings UI offers (AdminPanel's 15s/30s/60s/2min selector)
// and the floor connectAllForUser accepts from user preferences. Anything that must not
// collide with a sync tick is defined against this.
export const MIN_SYNC_INTERVAL_MS = 15 * 1000;

// How long ImapFlow waits for a quiet connection before starting IDLE. Its own default is
// 15000ms, which exactly equals MIN_SYNC_INTERVAL_MS — a tick every 15s cleared the arming
// timer ~100ms before it could fire, so IDLE never started. Kept well below the minimum tick
// so IDLE engages in every configuration, and above the sub-second gaps a single sync leaves
// between its own commands so we don't inject IDLE/DONE round trips mid-sequence.
export const AUTO_IDLE_DELAY_MS = 3000;

// Consecutive health checks (90s apart) an IDLE-capable account may be observed NOT idling
// before we warn. IDLE covers all but a moment of each cycle, so three straight misses means
// push is not running and the account has silently degraded to polling.
const IDLE_MISS_WARN_STREAK = 3;

// How often to actively probe each connected account for a "deaf" sync connection —
// one that still passes commands but has stopped reflecting new mail (the ~60-min
// delay we observed). A fresh connection's UID SEARCH is authoritative; if the server
// holds any UID above our highest synced UID, the persistent connection missed new mail
// and is force-reconnected. Accounts are probed sequentially, so worst-case new-mail
// latency is ~this interval only when providers respond promptly; several simultaneously
// unreachable servers can serialize-delay later accounts within a cycle.
const STALENESS_CHECK_MS = 3 * 60 * 1000;

// A sync tick that has been running longer than this is "hung" (half-open connection) —
// a normal INBOX sync fetches 20 messages, envelope/flags only, and completes in a few
// seconds. The staleness check uses this to tell a HEALTHY in-flight sync (started
// recently, about to commit — leave it alone) from a HUNG one that has pinned the
// account's sync lock and must be torn down so a fresh reconnect can catch up. Generous
// enough (30s) that a merely-slow-but-progressing sync is not misread as hung, yet well
// below the 55s sync wall-clock so recovery beats the slow timeout-then-reconnect self-heal.
const SYNC_HUNG_MS = 30 * 1000;

// Durable flag push. A read/star change is written to the DB and pushed to IMAP
// immediately; if that push fails (deaf/half-open pool connection, provider blip) the
// message is queued here and re-pushed every cycle until the server confirms — otherwise
// a later flag-sync PULL would silently revert the user's change. The cycle interval MUST
// stay below the 30s read_changed_at/star_changed_at "local wins" window: each cycle
// re-bumps the marker so that window never lapses while a push is still outstanding, which
// is why we don't need to touch the three pull-sync guards. Give up (clear the marker so
// the server's truth can show through) after MAX_ATTEMPTS connected failures.
const FLAG_PUSH_RECONCILE_MS = 15 * 1000;
const FLAG_PUSH_MAX_ATTEMPTS = 40;   // ~10 min of connected retries before honest revert
const FLAG_PUSH_PER_CYCLE = 30;      // cap setFlag attempts per account per cycle (bounds cycle time)

// Unicode bidi override/embedding characters that can visually reverse a filename,
// making "malware.exe" display as "malware.pdf" to the user.
// U+202A-U+202E: LRE, RLE, PDF, LRO, RLO
// U+2066-U+2069: LRI, RLI, FSI, PDI
// U+200F: RTL mark  U+061C: Arabic letter mark
// A character class: joined without brackets, the pattern only matched all eleven characters in a
// row, so no real filename was ever cleaned and the attachment list showed the spoofed name.
const BIDI_OVERRIDE_RE = /[\u202A-\u202E\u2066-\u2069\u200F\u061C]/g;

// The attachment list from the BODYSTRUCTURE sync fetches for every new message, without any body
// part. It is the walk fetchMessageBody runs, so opening the message later stores the same list.
// New mail is classified for spam at insert, before any body is fetched, and with the list left
// empty the attachment rules and flags never saw a file (#457).
export function attachmentsFromStructure(msg) {
  if (!msg?.bodyStructure) return [];
  const results = { textParts: [], attachments: [] };
  walkStructure(msg.bodyStructure, results);
  return results.attachments;
}

// Extract html/text/attachments from an already-fetched msg (no extra IMAP round-trip)
export function extractBodyFromMsg(msg) {
  if (!msg.bodyStructure) return { html: null, text: null, attachments: [] };
  const results = { textParts: [], attachments: [] };
  walkStructure(msg.bodyStructure, results);
  if (results.textParts.length === 0 && bodyFallbackApplies(results)) {
    const rootType = (msg.bodyStructure.type || '').toLowerCase();
    results.textParts.push({
      part: msg.bodyStructure.part || '1',
      type: (rootType === 'text/html' || rootType === 'text/plain') ? rootType : 'text/plain',
      encoding: msg.bodyStructure.encoding || '',
    });
  }
  let html = null, text = null;
  for (const part of results.textParts) {
    const buf = msg.bodyParts?.get(part.part);
    if (!buf) continue;
    const decoded = decodeBody(buf, part.encoding, part.charset);
    if (part.type === 'text/html' && !html) html = decoded;
    else if (part.type === 'text/plain' && !text) text = decoded;
  }
  html = adoptReferencedImages(results, html);
  listUnreferencedInlineImages(results, html);
  // An image whose Content-Location only the server can tell (noteBodyImageCandidate) may be one
  // the HTML shows, when the HTML has an image URL nothing here resolved: the body is left to
  // fetchMessageBody, which reads the location, rather than cached with that image broken for good.
  // Only sync and backfill with a provider's fetchBody on cache this body; no profile sets it now.
  const deferred = Boolean(html)
    && (results.imageCandidates || []).some(c => c.needsLocation && !c.adopted)
    && hasUnresolvedImageUrl(html);
  return { html, text, attachments: results.attachments, deferred };
}

// Decode a MIME body part from its raw Buffer.
//
// encoding: transfer encoding (quoted-printable, base64, 7bit, 8bit, binary)
// charset:  character set from Content-Type (utf-8, windows-1252, iso-8859-1, …)
//
// Key invariant: we work with Buffers of raw bytes until the very last step so
// that multi-byte sequences (e.g. =E2=80=94 → em-dash in UTF-8) are reassembled
// correctly before being interpreted as any character set.
function decodeQuotedPrintableToBuffer(input) {
  const qpStr = Buffer.isBuffer(input) ? input.toString('ascii') : String(input || '');
  const cleaned = qpStr.replace(/=\r\n/g, '').replace(/=\n/g, '');
  const bytes = [];
  let i = 0;
  while (i < cleaned.length) {
    if (cleaned[i] === '=' && i + 2 < cleaned.length) {
      const hex = cleaned.slice(i + 1, i + 3);
      if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
        bytes.push(parseInt(hex, 16));
        i += 3;
        continue;
      }
    }
    bytes.push(cleaned.charCodeAt(i) & 0xFF);
    i++;
  }
  return Buffer.from(bytes);
}

function decodeBytes(rawBytes, charset) {
  let cs = (charset || 'utf-8').toLowerCase().trim().replace(/^['"]|['"]$/g, '');
  if (!cs || cs === 'us-ascii' || cs === 'ascii') cs = 'utf-8'; // ASCII ⊂ UTF-8
  try {
    return new TextDecoder(cs, { fatal: false }).decode(rawBytes);
  } catch {
    return rawBytes.toString('utf8'); // unknown charset — best effort
  }
}

function decodeTransferPayload(payload, encoding, charset) {
  const enc = (encoding || '').toLowerCase();
  if (enc === 'base64') {
    const b64 = String(payload || '').replace(/\s/g, '');
    try { return decodeBytes(Buffer.from(b64, 'base64'), charset); } catch { /* fall through */ }
  }
  if (enc === 'quoted-printable') {
    return decodeBytes(decodeQuotedPrintableToBuffer(payload), charset);
  }
  return decodeBytes(Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload || ''), 'utf8'), charset);
}

function parseMimeHeaders(headerBlock) {
  const headers = {};
  for (const line of headerBlock.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const m = line.match(/^([^:]+):\s*([\s\S]*)$/);
    if (m) headers[m[1].toLowerCase()] = m[2].trim();
  }
  return headers;
}

// Some broken IMAP servers/messages return a whole multipart fragment when a text
// part is requested: the payload starts with a MIME boundary and embedded
// Content-Type/Content-Transfer-Encoding headers. If passed to the sanitizer as
// HTML, users see boundary lines and quoted-printable garbage (=D0=..., =3D).
function unwrapEmbeddedMimeText(decoded, depth = 0) {
  if (depth >= 5) return decoded;
  const start = String(decoded || '').trimStart();
  if (!/^--[^\r\n]+\r?\nContent-/i.test(start)) return decoded;

  const firstLineEnd = start.search(/\r?\n/);
  if (firstLineEnd < 0) return decoded;
  const marker = start.slice(0, firstLineEnd).trim();
  const boundary = marker.replace(/^--/, '');
  if (!boundary) return decoded;

  const escapedBoundary = boundary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const partRe = new RegExp(`(?:^|\\r?\\n)--${escapedBoundary}(?:--)?\\r?\\n?`, 'g');
  const candidates = [];

  for (const part of start.split(partRe)) {
    const trimmed = part.replace(/^\r?\n/, '');
    const sep = trimmed.search(/\r?\n\r?\n/);
    if (sep < 0) continue;
    const headerBlock = trimmed.slice(0, sep);
    const payload = trimmed.slice(sep + (trimmed.slice(sep).startsWith('\r\n\r\n') ? 4 : 2));
    const headers = parseMimeHeaders(headerBlock);
    const ct = headers['content-type']?.match(/^([^;]+)([\s\S]*)$/);
    if (!ct) continue;
    const type = ct[1].toLowerCase().trim();
    if (type !== 'text/html' && type !== 'text/plain') continue;
    const charset = ct[2].match(/charset=(?:"([^"]+)"|([^;\s]+))/i)?.[1]
      || ct[2].match(/charset=(?:"([^"]+)"|([^;\s]+))/i)?.[2]
      || 'utf-8';
    candidates.push({
      type,
      text: decodeTransferPayload(payload, headers['content-transfer-encoding'] || '', charset),
    });
  }
  const best = candidates.find(p => p.type === 'text/html') || candidates.find(p => p.type === 'text/plain');
  return best ? unwrapEmbeddedMimeText(best.text, depth + 1) : decoded;
}

// Decode a MIME body part from its raw Buffer.
//
// encoding: transfer encoding (quoted-printable, base64, 7bit, 8bit, binary)
// charset:  character set from Content-Type (utf-8, windows-1252, iso-8859-1, …)
//
// Key invariant: we work with Buffers of raw bytes until the very last step so
// that multi-byte sequences (e.g. =E2=80=94 → em-dash in UTF-8) are reassembled
// correctly before being interpreted as any character set.
function decodeBody(buf, encoding, charset) {
  const enc = (encoding || '').toLowerCase();
  let rawBytes;
  if (enc === 'base64') {
    const b64 = (Buffer.isBuffer(buf) ? buf : Buffer.from(buf)).toString('ascii').replace(/\s/g, '');
    try { rawBytes = Buffer.from(b64, 'base64'); } catch { rawBytes = buf; }
  } else if (enc === 'quoted-printable') {
    rawBytes = decodeQuotedPrintableToBuffer(buf);
  } else {
    rawBytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  }

  return unwrapEmbeddedMimeText(decodeBytes(rawBytes, charset));
}

function looksLikeTextPayload(buf) {
  if (!buf || buf.length === 0) return false;
  const sample = Buffer.isBuffer(buf) ? buf.subarray(0, 512).toString('ascii') : String(buf).slice(0, 512);
  return /(?:<html|<!doctype|<style|Content-Type:|Content-Transfer-Encoding:|=D0|=D1|=3D|&lt;html|&lt;style)/i.test(sample);
}

function decodeAttachmentBuffer(buf, encoding) {
  const enc = (encoding || '').toLowerCase();
  if (enc === 'base64') {
    return Buffer.from(buf.toString('utf8').replace(/\s/g, ''), 'base64');
  }
  if (enc === 'quoted-printable') {
    const qpStr = buf.toString('ascii');
    const cleaned = qpStr.replace(/=\r\n/g, '').replace(/=\n/g, '');
    const bytes = [];
    let i = 0;
    while (i < cleaned.length) {
      if (cleaned[i] === '=' && i + 2 < cleaned.length) {
        const hex = cleaned.slice(i + 1, i + 3);
        if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
          bytes.push(parseInt(hex, 16));
          i += 3;
          continue;
        }
      }
      bytes.push(cleaned.charCodeAt(i) & 0xFF);
      i++;
    }
    return Buffer.from(bytes);
  }
  // 7bit / 8bit / binary — raw bytes, no decoding needed
  return Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
}

// The single-part body fallback exists for a bare root whose type walkStructure
// does not recognize. When the walk filed parts as attachments and found no
// text, the message simply has no body (e.g. a DMARC report that is just an
// application/zip, or a multipart/mixed holding only a file) — re-serving the
// first part as text/plain rendered decoded binary as the message. A collected
// text/calendar part is not an unrecognized root either: fetchMessageBody
// renders it as an invite card, and promoting it here served raw VCALENDAR
// source as the message text.
export function bodyFallbackApplies(results) {
  return !(results.attachments || []).length && !(results.calendarParts || []).length;
}

export function walkStructure(node, results) {
  walkNode(node, results, false);
  // A text part that carries a filename is an attached file (an .html report, a
  // .txt log) when the message also has an unnamed text part serving as its
  // body. Senders often mark such files inline or omit the disposition, so the
  // disposition check alone absorbed them into the body candidates and they
  // vanished from the attachment list. When every text part is named, leave
  // them as body — some clients name their body parts.
  const named = results.textParts.filter(p => p.filename);
  if (!named.length || named.length === results.textParts.length) return;
  results.textParts = results.textParts.filter(p => !p.filename);
  for (const p of named) {
    results.attachments.push({
      part: p.part,
      filename: p.filename,
      type: p.rawType,
      encoding: p.encoding || 'base64',
      size: p.size,
      disposition: p.disposition,
    });
  }
}

// A cid: reference in HTML or CSS, with or without angle brackets: src="cid:abc123" and
// src="cid:<abc123>". The Content-ID ends where the URL does: at whitespace, a quote, ')', an
// angle bracket or the '&' of &quot;. So cid:logo-dark is not a reference to logo.
const CID_REFERENCE_RE = /cid:<?([^\s"'<>)&]+)>?/gi;

// A cid: URL is percent-encoded (RFC 2392: cid:foo4%25foo1@bar.net names the Content-ID
// <foo4%foo1@bar.net>), and Content-IDs compare without regard to case. cidMatcher(has) returns
// a function giving the key a reference names, as written or else decoded, for which has(key) is
// true, or ''. Decoding is tried only when the reference as written matches nothing, once per
// distinct reference, and only for percent-encoded ASCII: a Content-ID is ASCII (RFC 5322), and
// decodeURIComponent cannot throw on it. A body of malformed or non-ASCII references otherwise
// spent most of its time in decodeURIComponent's exceptions.
const PERCENT_ENCODED_ASCII_RE = /^(?:[^%]|%[0-7][0-9A-Fa-f])*$/;

function cidMatcher(has) {
  const decoded = new Map();
  return (cid) => {
    const raw = cid.toLowerCase();
    if (has(raw)) return raw;
    if (!raw.includes('%')) return '';
    let key = decoded.get(cid);
    if (key === undefined) {
      key = PERCENT_ENCODED_ASCII_RE.test(cid) ? decodeURIComponent(cid).toLowerCase() : '';
      decoded.set(cid, key);
    }
    return key && has(key) ? key : '';
  };
}

// An inline image is shown only where the HTML references its Content-ID, so one
// the HTML never references, or any when there is no HTML body (a photo sent
// inline with a plain-text message), is listed as an attachment instead.
function listUnreferencedInlineImages(results, html) {
  const cids = new Set((results.inlineImages || []).map(img => img.cid.toLowerCase()));
  const match = cidMatcher(key => cids.has(key));
  const referenced = new Set();
  for (const [, cid] of (html || '').matchAll(CID_REFERENCE_RE)) {
    const key = match(cid);
    if (key) referenced.add(key);
  }
  for (const img of results.inlineImages || []) {
    if (referenced.has(img.cid.toLowerCase())) continue;
    results.attachments.push({
      part: img.part,
      filename: img.filename || `image.${mimeToExtension(img.type.split('/')[1])}`,
      type: img.rawType || img.type,
      encoding: img.encoding,
      size: img.size,
      disposition: img.disposition,
    });
  }
}

// Content-Locations and file names longer than this are never matched.
const MAX_RELATED_NAME_LENGTH = 2048;
// An image larger than this (its encoded size, as the server's BODYSTRUCTURE gives it, never the
// sender's Content-Disposition size= parameter) stays an attachment even when the HTML references
// it: embedding copies the whole image into the stored body, and the layout images this is for
// (#640) are a few KB. A photo past it is a file to download.
const MAX_ADOPTED_IMAGE_BYTES = 5 * 1024 * 1024;
// A file name matches only on an image part named like an image, or not named with any extension:
// an image/* part called "report.pdf" is a file, whatever the HTML says.
const IMAGE_NAME_RE = /\.(?:png|gif|jpe?g|jpe|jfif|webp|bmp|avif|svg|ico|tiff?)$/i;
const imageFileName = (filename) => (filename && (!filename.includes('.') || IMAGE_NAME_RE.test(filename)) ? filename : '');

// The image type a leaf part is shown as, or '' when it is not an image. Some mailers send a
// layout image as application/octet-stream, or with no type, named header.jpg (#640): the name
// makes it a likely image, shown only once its bytes are one (sniffedImageType). image/jpg and
// other aliases become the standard type.
function imageTypeOf(type, filename) {
  if (type.startsWith('image/')) return standardImageType(type);
  return !type || type === 'application/octet-stream' ? rasterImageTypeOfName(filename) : '';
}

// The image type a part's first bytes show (sniffImageType), from its encoded body: only the start
// is decoded.
function sniffedImageType(buf, encoding) {
  const head = buf.subarray(0, 256);
  const enc = (encoding || '').toLowerCase();
  if (enc === 'base64') return sniffImageType(Buffer.from(head.toString('ascii').replace(/\s/g, '').slice(0, 64), 'base64'));
  return sniffImageType(enc === 'quoted-printable' ? decodeQuotedPrintableToBuffer(head) : head);
}

// Elements whose content is raw text or never rendered: nothing inside them is markup that shows
// an image (and a <style>'s url()s are scanned as CSS). <plaintext> runs to the end of the document.
const RAW_TEXT_TAGS = ['script', 'style', 'textarea', 'title', 'xmp', 'noscript', 'noembed', 'noframes', 'iframe'];
const RAW_TEXT_END_RES = new Map(RAW_TEXT_TAGS.map(tag => [tag, new RegExp(`</${tag}`, 'gi')]));
// The tags whose image URLs survive sanitizeEmail: src on <img>, background on the table tags
// (a data: background is kept there only), and style on any tag but the ones it drops. A
// reference elsewhere (<body background>, <iframe src>) would adopt an image that then vanished.
const BACKGROUND_TAGS = new Set(['table', 'tr', 'td', 'th']);
const DROPPED_STYLE_TAGS = new Set(['html', 'head', 'body']);
const CSS_URL_RE = /url\(/gi;

const isHtmlSpace = (c) => c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f';
const isTagNameChar = (code) => (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);

// Calls onValue(start, end, unquotedAttribute) for each url(...) value in CSS text html[a, b). The
// text is sliced first, so a search never runs past it: with many style attributes and no url(,
// a search from each one to the end of the document would be quadratic.
function scanCssUrls(html, a, b, onValue) {
  const css = html.slice(a, b);
  const re = new RegExp(CSS_URL_RE.source, 'gi');
  let match;
  while ((match = re.exec(css)) !== null) {
    let p = match.index + 4;
    while (p < css.length && isHtmlSpace(css[p])) p++;
    const quote = css[p] === '"' || css[p] === "'" ? css[p] : css.startsWith('&quot;', p) ? '&quot;' : '';
    const start = p + quote.length;
    let end;
    if (quote) {
      end = css.indexOf(quote, start);
      if (end < 0) return;
    } else {
      end = start;
      while (end < css.length && css[end] !== ')' && !isHtmlSpace(css[end])) end++;
    }
    onValue(a + start, a + end, false, false);
    re.lastIndex = end;
  }
}

// Calls onValue(start, end, unquotedAttribute, isImgSrc) for every image URL in the HTML's markup
// that sanitizeEmail keeps: <img src>, background= on table tags, and url() in a style attribute or
// a <style> element. Text, comments, declarations, processing instructions and raw-text elements
// (RAW_TEXT_TAGS) are skipped, so "src=chart.png" written in a message, a name in a comment or a
// <textarea>, is not a reference. One forward pass: every index only moves ahead.
function scanImageUrls(html, onValue) {
  const n = html.length;
  let i = 0;
  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt < 0) return;
    if (html.startsWith('!--', lt + 1)) {
      const end = html.indexOf('-->', lt + 4);
      if (end < 0) return;
      i = end + 3;
      continue;
    }
    // <!DOCTYPE ...>, <![CDATA[ ...>, <?xml ...?>: the HTML parser ends each at the first '>'.
    if (html[lt + 1] === '!' || html[lt + 1] === '?') {
      const end = html.indexOf('>', lt + 2);
      if (end < 0) return;
      i = end + 1;
      continue;
    }
    let p = lt + 1;
    const closing = html[p] === '/';
    if (closing) p++;
    const nameStart = p;
    while (p < n && isTagNameChar(html.charCodeAt(p))) p++;
    if (p === nameStart) { i = lt + 1; continue; }
    const tag = p - nameStart <= 9 ? html.slice(nameStart, p).toLowerCase() : '';
    for (;;) {
      while (p < n && (isHtmlSpace(html[p]) || html[p] === '/')) p++;
      if (p >= n) return;
      if (html[p] === '>') { p++; break; }
      const attrStart = p;
      while (p < n && !isHtmlSpace(html[p]) && html[p] !== '=' && html[p] !== '>' && html[p] !== '/') p++;
      if (p === attrStart) { p++; continue; }
      const attr = p - attrStart <= 10 ? html.slice(attrStart, p).toLowerCase() : '';
      while (p < n && isHtmlSpace(html[p])) p++;
      if (html[p] !== '=') continue;
      p++;
      while (p < n && isHtmlSpace(html[p])) p++;
      let start, end;
      const quoted = html[p] === '"' || html[p] === "'";
      if (quoted) {
        start = p + 1;
        end = html.indexOf(html[p], start);
        if (end < 0) return;
        p = end + 1;
      } else {
        start = p;
        while (p < n && !isHtmlSpace(html[p]) && html[p] !== '>') p++;
        end = p;
      }
      if (closing) continue;
      if (attr === 'src' && tag === 'img') onValue(start, end, !quoted, true);
      else if (attr === 'background' && BACKGROUND_TAGS.has(tag)) onValue(start, end, !quoted, false);
      else if (attr === 'style' && !DROPPED_STYLE_TAGS.has(tag)) scanCssUrls(html, start, end, onValue);
    }
    i = p;
    if (closing) continue;
    if (tag === 'plaintext') return;
    const endRe = RAW_TEXT_END_RES.get(tag);
    if (endRe) {
      endRe.lastIndex = i;
      const match = endRe.exec(html);
      const end = match ? match.index : n;
      if (tag === 'style') scanCssUrls(html, i, end, onValue);
      i = end;
    }
  }
}

// The value of an image URL as the HTML means it: '&amp;' is '&' in an attribute.
function imageUrlText(html, start, end) {
  const value = html.slice(start, end).trim();
  return value.includes('&amp;') ? value.replaceAll('&amp;', '&') : value;
}

// Where the image URL html[start, end) starts past any spaces inside the quotes when it is a cid:
// URL, else -1; cidOfUrl gives the Content-ID that URL names (cid:x, cid:<x>).
function cidUrlStart(html, start, end) {
  while (start < end && isHtmlSpace(html[start])) start++;
  return end - start >= 5 && html.slice(start, start + 4).toLowerCase() === 'cid:' ? start : -1;
}
const cidOfUrl = (html, start, end) => html.slice(start + 4, end).trim().replace(/^<|>$/g, '');

// Where a cid: image URL starts in the HTML (past any spaces inside the quotes), for each one
// onCid(cid, offset, isImgSrc) is called with the Content-ID it names (cid:x, cid:<x>).
function scanCidImageUrls(html, onCid) {
  scanImageUrls(html, (start, end, unquoted, isImgSrc) => {
    const at = cidUrlStart(html, start, end);
    const cid = at < 0 ? '' : cidOfUrl(html, at, end);
    if (cid) onCid(cid, at, isImgSrc);
  });
}

// Whether the HTML has an image URL that is neither cid: nor data:, one a Content-Location could be.
function hasUnresolvedImageUrl(html) {
  let found = false;
  scanImageUrls(html, (start, end) => {
    if (found || end <= start) return;
    const value = html.slice(start, Math.min(end, start + 5)).toLowerCase();
    if (!value.startsWith('cid:') && !value.startsWith('data:')) found = true;
  });
  return found;
}

// The Content-Location of a part from its MIME header (BODY[part.MIME]), unfolded; '' when it has
// none. Only the first 16 KB are read: a part header is a few lines.
export function contentLocationFromMimeHeader(buf) {
  if (!buf) return '';
  const header = buf.subarray(0, 16384).toString('utf8').replace(/\r?\n[ \t]+/g, ' ');
  for (const line of header.split(/\r?\n/)) {
    if (line.slice(0, 17).toLowerCase() === 'content-location:') return line.slice(17).trim();
  }
  return '';
}

// Some senders mark the images their HTML shows as attachments, or reference them by file name
// (or inside a multipart/related by Content-Location) instead of cid:, or write the file name as
// the cid: (#640). Each image the HTML does reference (noteBodyImageCandidate) joins the inline
// images, and each reference by name becomes a cid: reference to its Content-ID, so the inline
// image embedding, its repeat budget and the cid cache handling (#595) treat it like any other.
//
// Inside a multipart/related the image is part of the page (header, badges, social icons) and
// leaves the attachment list. Outside one it is a file the sender also shows, a photo cited by
// cid: in the text: it stays listed, to download, as Gmail shows it. An image the HTML never
// references stays an attachment, and so does one past MAX_ADOPTED_IMAGE_BYTES, or one whose
// Content-ID an inline image or an earlier candidate already has: the HTML's reference resolves
// to that one, and adopting the second dropped a real attachment from the list.
//
// A part without a usable Content-ID gets one with a per-fetch nonce, so a sender writing
// cid:part-2-...@mailflow.invalid cannot reach it. Returns the HTML.
function adoptReferencedImages(results, html) {
  results.inlineImages = results.inlineImages || [];
  const candidates = (results.imageCandidates || []).filter(c => !(c.sizeKnown && c.serverSize > MAX_ADOPTED_IMAGE_BYTES));
  if (!html || (!candidates.length && !results.inlineImages.some(img => img.relatedNames || img.filename))) return html;

  const nonce = randomBytes(6).toString('hex');
  const synthetic = (part) => `part-${part}-${nonce}@mailflow.invalid`;
  const usable = (cid) => Boolean(cid) && !/[\s"'<>)&]/.test(cid);
  const taken = new Set(results.inlineImages.map(img => img.cid.toLowerCase()));
  for (const candidate of candidates) {
    const key = candidate.cid.toLowerCase();
    candidate.ownCid = candidate.cid && !taken.has(key) ? candidate.cid : '';
    if (candidate.ownCid) taken.add(key);
  }

  const byName = new Map();
  const nameFor = (names, target) => {
    for (const name of names) {
      if (name && name.length <= MAX_RELATED_NAME_LENGTH && !byName.has(name)) byName.set(name, target);
    }
  };
  for (const img of results.inlineImages) {
    if (img.relatedNames && usable(img.cid)) nameFor(img.relatedNames, { cid: img.cid });
  }
  // A part whose size the server did not give is matched only by a cid: reference from inside its
  // multipart/related, the way mailers build a page's images: one an unbounded file name or
  // location could claim might be any size, and is left an attachment.
  const targetOf = (candidate) => ({ cid: usable(candidate.ownCid) ? candidate.ownCid : synthetic(candidate.part), candidate });
  for (const candidate of candidates) {
    if (candidate.sizeKnown) nameFor(candidate.names, targetOf(candidate));
  }

  // cid:header.jpg where header.jpg is an image's file name, not its Content-ID. It names that
  // image only when no Content-ID answers it and no other image part has the name (null here).
  // A known limit: a reply quoting an Outlook body written as a bare cid:image001.png now shows
  // the new message's own image001.png there, a wrong image where it showed a broken one. Outlook's
  // usual cid:image001.png@01DA... is not a file name, and stays unresolved.
  const byFileName = new Map();
  const fileNameFor = (filename, target) => {
    const name = imageFileName(filename);
    if (!name || name.length > MAX_RELATED_NAME_LENGTH) return;
    const key = name.toLowerCase();
    byFileName.set(key, byFileName.has(key) ? null : target);
  };
  for (const img of results.inlineImages) fileNameFor(img.filename, usable(img.cid) ? { cid: img.cid } : null);
  const eligible = new Set(candidates.filter(c => c.sizeKnown));
  for (const candidate of results.imageCandidates || []) {
    fileNameFor(candidate.filename, eligible.has(candidate) ? targetOf(candidate) : null);
  }
  const resolves = cidMatcher(key => taken.has(key));
  const fileNamed = cidMatcher(key => Boolean(byFileName.get(key)));

  const adopted = new Map();
  if (byName.size || byFileName.size) {
    let out = '';
    let last = 0;
    scanImageUrls(html, (start, end, unquoted) => {
      let target = byName.get(imageUrlText(html, start, end));
      if (!target && byFileName.size) {
        const at = cidUrlStart(html, start, end);
        const cid = at < 0 ? '' : cidOfUrl(html, at, end);
        if (cid && !resolves(cid)) target = byFileName.get(fileNamed(cid));
      }
      if (!target || start < last) return;
      // Quoted, so the '>' closing the tag never reads as the end of a cid:<...> reference.
      const cid = unquoted ? `"cid:${target.cid}"` : `cid:${target.cid}`;
      out += `${html.slice(last, start)}${cid}`;
      last = end;
      if (target.candidate) adopted.set(target.candidate, target.cid);
    });
    if (last > 0) html = out + html.slice(last);
  }
  const owned = new Map(candidates.filter(c => c.ownCid).map(c => [c.ownCid.toLowerCase(), c]));
  const match = cidMatcher(key => owned.has(key));
  scanCidImageUrls(html, (cid) => {
    const candidate = owned.get(match(cid));
    if (candidate && !adopted.has(candidate) && (candidate.sizeKnown || candidate.inRelated)) {
      adopted.set(candidate, candidate.ownCid);
    }
  });
  if (!adopted.size) return html;

  const delisted = new Set();
  for (const [candidate, cid] of adopted) {
    candidate.adopted = true;
    // A part only named like an image leaves the list once its bytes show it is one (fetchMessageBody).
    if (candidate.entry && candidate.inRelated && !candidate.sniff) delisted.add(candidate.entry);
    results.inlineImages.push({
      part: candidate.part,
      type: candidate.type,
      encoding: candidate.encoding,
      cid,
      filename: candidate.filename,
      size: candidate.size,
      disposition: candidate.disposition,
      // Still listed: marked shownInline once embedded, so a forward does not send it twice.
      ...(candidate.entry && !candidate.inRelated ? { listed: candidate.entry } : {}),
      ...(candidate.sniff ? { sniff: true, ...(candidate.entry && candidate.inRelated ? { delist: candidate.entry } : {}) } : {}),
    });
  }
  // In place: fetchMessageBody holds this array as the message's attachment list.
  for (let i = results.attachments.length - 1; i >= 0; i--) {
    if (delisted.has(results.attachments[i])) results.attachments.splice(i, 1);
  }
  return html;
}

function findPart(node, partNum) {
  if (!node) return null;
  if (node.part === partNum) return node;
  for (const child of node.childNodes || []) {
    const found = findPart(child, partNum);
    if (found) return found;
  }
  return null;
}

// A forwarded message attached as a file ("Forward as attachment" in Gmail, Outlook or MailFlow) is
// a message/rfc822 part, and imapflow gives it the embedded message's structure as children. Walking
// into those children filed the forwarded message's parts as the outer message's own: the .eml never
// appeared, its files looked attached directly, and its text could replace the real body. Only a
// part marked as a file (an attachment disposition or a filename) counts: a bounce report embeds the
// original without either, and showing its text inline is the useful rendering there.
function isAttachedMessage(node, type) {
  if (type !== 'message/rfc822' || !node.childNodes?.length) return false;
  const disposition = (node.disposition || '').toLowerCase();
  return disposition === 'attachment'
    || Boolean(node.dispositionParameters?.filename || node.parameters?.name);
}

// Inner files are only listed by name and type, on the .eml itself, so the attachment list shows one
// file while the antispam attachment rules still see a program hidden inside the forward (#457). The
// list is capped to keep the stored row small; risky files go first, so padding a forward with
// harmless files cannot push a program past the cap.
const MAX_CONTAINED_ATTACHMENTS = 50;

function isRiskyAttachmentName(filename) {
  const name = String(filename || '');
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
  return BLOCK.has(ext) || WARN.has(ext);
}

function pushAttachedMessage(node, results) {
  const rawFilename = node.dispositionParameters?.filename || node.parameters?.name
    || `${truncateFilename(node.envelope?.subject || 'message', 80)}.eml`;
  // eslint-disable-next-line no-control-regex -- a folded subject can carry CR/LF and other controls
  const filename = rawFilename.replace(BIDI_OVERRIDE_RE, '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim() || 'message.eml';
  const inner = { textParts: [], attachments: [], inlineImages: [], calendarParts: [] };
  for (const child of node.childNodes) walkStructure(child, inner);
  const all = inner.attachments.flatMap(att => [{ filename: att.filename, type: att.type }, ...(att.contains || [])]);
  const contains = [
    ...all.filter(entry => isRiskyAttachmentName(entry.filename)),
    ...all.filter(entry => !isRiskyAttachmentName(entry.filename)),
  ].slice(0, MAX_CONTAINED_ATTACHMENTS);
  results.attachments.push({
    part: node.part || '1',
    filename,
    type: 'message/rfc822',
    encoding: node.encoding || '7bit',
    size: node.dispositionParameters?.size ? parseInt(node.dispositionParameters.size) : node.size || 0,
    disposition: (node.disposition || '').toLowerCase(),
    ...(contains.length ? { contains } : {}),
  });
}

// A report (multipart/report: a bounce, a delivery delay, a read receipt) says what happened in its
// own text, then carries the original message, usually unmarked. Walked into, the original's HTML
// became the body over the report's plain-text notice, so a bounce showed the message that bounced
// and not why (#812). When the report has text of its own, that is the body and the original is
// listed as an .eml, as an attached forward is; with none, its original is still shown inline.
function reportOwnText(node) {
  const type = (node?.type || '').toLowerCase();
  if (type.startsWith('message/')) return false;
  if (node.childNodes?.length) return node.childNodes.some(reportOwnText);
  return (type === 'text/plain' || type === 'text/html')
    && (node.disposition || '').toLowerCase() !== 'attachment'
    && !(node.dispositionParameters?.filename || node.parameters?.name);
}

// inRelated: the part sits inside a multipart/related, whose images the HTML may reference by
// Content-Location or file name rather than by Content-ID (RFC 2557).
function walkNode(node, results, inRelated) {
  if (!node) return;
  const type = (node.type || '').toLowerCase();
  if (isAttachedMessage(node, type)) {
    pushAttachedMessage(node, results);
    return;
  }
  if (type === 'multipart/report' && node.childNodes?.some(reportOwnText)) {
    for (const child of node.childNodes) {
      const childType = (child.type || '').toLowerCase();
      if (childType === 'message/rfc822' && child.childNodes?.length) pushAttachedMessage(child, results);
      else walkNode(child, results, inRelated);
    }
    return;
  }
  if (node.childNodes && node.childNodes.length > 0) {
    const related = inRelated || type === 'multipart/related';
    for (const child of node.childNodes) walkNode(child, results, related);
    return;
  }
  const disposition = (node.disposition || '').toLowerCase();
  const rawFilename = node.dispositionParameters?.filename || node.parameters?.name || null;
  const filename = rawFilename ? rawFilename.replace(BIDI_OVERRIDE_RE, '').trim() || 'attachment' : null;
  const imageType = imageTypeOf(type, filename);
  // Typed by its name alone: its bytes decide (sniffedImageType).
  const sniff = Boolean(imageType) && !type.startsWith('image/');
  // A part explicitly marked Content-Disposition: attachment is an attachment
  // no matter its MIME type. Checking the text/* types first used to absorb
  // attached .html/.txt files into the message body: the paperclip showed
  // (detectAttachments keys on disposition) but the file never appeared in
  // the attachment list — and an attached HTML file could even replace the
  // real message body.
  if (disposition === 'attachment') {
    const entry = {
      part: node.part || '1',
      filename: filename || 'attachment',
      type: node.type || 'application/octet-stream',
      encoding: node.encoding || 'base64',
      size: node.dispositionParameters?.size ? parseInt(node.dispositionParameters.size) : node.size || 0,
      disposition,
    };
    results.attachments.push(entry);
    if (imageType) noteBodyImageCandidate(node, results, inRelated, filename, entry, imageType, sniff);
  } else if (type === 'text/html' || type === 'application/xhtml+xml' || type === 'text/plain') {
    results.textParts.push({
      part: node.part || '1',
      type: type === 'text/plain' ? 'text/plain' : 'text/html',
      encoding: node.encoding || '',
      charset: node.parameters?.charset || 'utf-8',
      // Its size as the structure gives it: 0 is an empty part, which no fetch fills (fetchMessageBody).
      bytes: node.size,
      // A filename marks a possible attached file; walkStructure's post-pass
      // decides once the whole tree is known.
      ...(filename ? {
        filename,
        rawType: node.type || type,
        size: node.dispositionParameters?.size ? parseInt(node.dispositionParameters.size) : node.size || 0,
        disposition,
      } : {}),
    });
  } else if (type === 'text/calendar') {
    // Meeting invites (e.g. an Outlook forwarded meeting) can be the only
    // body part — collected separately so fetchMessageBody can render a
    // readable invite when no text/html or text/plain alternative exists.
    results.calendarParts = results.calendarParts || [];
    results.calendarParts.push({
      part: node.part || '1',
      encoding: node.encoding || '',
      charset: node.parameters?.charset || 'utf-8',
    });
  } else if (imageType && node.id && disposition !== 'attachment') {
    // Inline image referenced via cid: in the HTML body. One the HTML never
    // references is listed as an attachment once the body is known.
    results.inlineImages = results.inlineImages || [];
    results.inlineImages.push({
      part: node.part || '1',
      type: imageType,
      encoding: node.encoding || 'base64',
      // Content-ID header value is wrapped in angle brackets — strip them
      cid: (node.id || '').replace(/^<|>$/g, ''),
      filename,
      size: node.dispositionParameters?.size ? parseInt(node.dispositionParameters.size) : node.size || 0,
      disposition,
      ...(sniff ? { sniff, rawType: node.type || 'application/octet-stream' } : {}),
    });
    // Inside a multipart/related the HTML may name it by Content-Location or file name instead.
    if (inRelated) {
      results.inlineImages[results.inlineImages.length - 1].relatedNames = [(node.location || '').trim(), imageFileName(filename)];
    }
  } else if (filename) {
    // Named non-text part without an explicit disposition — still an attachment.
    const entry = {
      part: node.part || '1',
      filename,
      type: node.type || 'application/octet-stream',
      encoding: node.encoding || 'base64',
      size: node.dispositionParameters?.size ? parseInt(node.dispositionParameters.size) : node.size || 0,
      disposition,
    };
    results.attachments.push(entry);
    if (imageType) noteBodyImageCandidate(node, results, inRelated, filename, entry, imageType, sniff);
  } else if (imageType && inRelated) {
    // Unnamed, with no Content-ID: shown only if the HTML references its Content-Location.
    noteBodyImageCandidate(node, results, inRelated, null, null, imageType);
  }
}

// An image filed as an attachment above (or, unnamed, not listed at all) that the HTML may still
// show: one with a Content-ID (senders mark some cid: images Content-Disposition: attachment), one
// inside a multipart/related that the HTML references by Content-Location or file name, or one
// elsewhere that it references by file name (#640). Whether the HTML references it is known only
// once the body is decoded (adoptReferencedImages); until then it stays an attachment, as the sync
// walk and the paperclip flag see it.
//
// imapflow reads a part's Content-Location from BODYSTRUCTURE only when more extension data
// follows it, and the location is the last field, so it is practically never there.
// needsLocation marks a part fetchMessageBody reads the MIME header of instead.
function noteBodyImageCandidate(node, results, inRelated, filename, entry, type, sniff = false) {
  const cid = (node.id || '').trim().replace(/^<|>$/g, '').trim();
  const name = imageFileName(filename);
  if (!cid && !inRelated && !name) return;
  const location = (node.location || '').trim();
  results.imageCandidates = results.imageCandidates || [];
  results.imageCandidates.push({
    entry,
    part: node.part || '1',
    type,
    encoding: node.encoding || 'base64',
    cid,
    filename,
    inRelated,
    sniff,
    // A Content-Location is a URL within the multipart/related's page only.
    names: inRelated ? [location, name] : [name],
    needsLocation: inRelated && !cid && !location,
    // The server's count of the part's bytes, for MAX_ADOPTED_IMAGE_BYTES. imapflow reads a
    // missing count as 0, so 0 is unknown.
    serverSize: node.size,
    sizeKnown: Number.isFinite(node.size) && node.size > 0,
    size: node.dispositionParameters?.size ? parseInt(node.dispositionParameters.size) : node.size || 0,
    disposition: (node.disposition || '').toLowerCase(),
  });
}


// Sanitize a date value — handles Go-style timestamps and other malformed dates
function safeDate(d) {
  if (!d) return new Date();
  const date = new Date(d);
  if (!isNaN(date.getTime())) return date;
  // Try stripping Go monotonic clock suffix (e.g. " m=+12345.678")
  const stripped = String(d).replace(/\s+m=[+-][\d.]+$/, '').trim();
  const date2 = new Date(stripped);
  if (!isNaN(date2.getTime())) return date2;
  return new Date();
}

// Builds the move-detector relocate guard from a set of relocate-exempt "label" folders,
// shared by the sync and backfill relocate UPDATEs so their exemption logic stays identical.
// A labeled message intentionally lives in multiple folders as sibling rows; relocating in
// place would collapse them and ping-pong the message. So a row is exempt from relocation
// when either the folder being synced ($1, the relocate target) or the row's current folder
// is an exempt label folder — both fall through to a sibling INSERT instead.
//
// The exempt folder set is generic: any plugin can contribute folders via the
// `relocateExemptFolders` collect-hook (see collectRelocateExemptFolders). GTD is the
// first contributor (its designated state folders). Nothing here knows about GTD.
//
// exemptFolders: array of exempt folder paths (empty when no plugin contributes any).
// paramIndex: the next positional bind index ($N) available in the caller's query.
// Returns { clause, params }. With no exempt folders the clause is '' and params is
// [], so an account with no label plugins runs byte-identical SQL to before this feature.
export function relocateExemptGuard(exemptFolders, paramIndex) {
  if (!exemptFolders || exemptFolders.length === 0) return { clause: '', params: [] };
  const p = `$${paramIndex}`;
  const clause =
    `\n                  AND $1 <> ALL(${p}::text[])` +
    `\n                  AND folder <> ALL(${p}::text[])`;
  return { clause, params: [exemptFolders] };
}

// DB half of copyMessage: insert the destination sibling row for a message that was
// just COPY'd from `fromFolder` to `toFolder`. Content columns are copied verbatim
// from the source row (same set the move CTE re-inserts); only uid ($4, the UIDPLUS
// copyuid) and folder ($5) change. ON CONFLICT (account_id, uid, folder) DO NOTHING
// makes it idempotent against the destination folder's next sync, which would insert
// the same row. Destination counts are bumped only when a row is actually created
// (RETURNING is empty if a sync beat us to it), and unread only when the copy is
// unread. Extracted (like relocateExemptGuard) so the DB behavior is unit-testable
// without a live IMAP pool.
export async function insertCopiedSibling(accountId, uid, fromFolder, toFolder, newUid) {
  const res = await query(`
    INSERT INTO messages (
      account_id, uid, folder, message_id, subject,
      from_name, from_email, to_addresses, cc_addresses,
      reply_to, in_reply_to, date, snippet, is_read, is_starred,
      has_attachments, flags, body_html, body_text, attachments,
      thread_references, thread_id, is_bulk,
      read_changed_at, star_changed_at, spam_score_sa, spam_score_ml,
      spam_verdict, spam_analyzed_at, spam_details, spam_user_override,
      category, list_unsubscribe, list_unsubscribe_post, unsubscribed_at, delivery_addresses, sender_name, sender_email,
      forwarded_from_name, forwarded_from_email, forwarded_via, bcc_addresses, plugin_annotations, provider_msgid
    )
    SELECT
      account_id, $4, $5, message_id, subject,
      from_name, from_email, to_addresses, cc_addresses,
      reply_to, in_reply_to, date, snippet, is_read, is_starred,
      has_attachments, flags, body_html, body_text, attachments,
      thread_references, thread_id, is_bulk,
      read_changed_at, star_changed_at, spam_score_sa, spam_score_ml,
      spam_verdict, spam_analyzed_at, spam_details, spam_user_override,
      category, list_unsubscribe, list_unsubscribe_post, unsubscribed_at, delivery_addresses, sender_name, sender_email,
      forwarded_from_name, forwarded_from_email, forwarded_via, bcc_addresses, plugin_annotations, provider_msgid
    FROM messages
    WHERE account_id = $1 AND folder = $2 AND uid = $3
    ON CONFLICT (account_id, uid, folder) DO NOTHING
    RETURNING id, is_read
  `, [accountId, fromFolder, uid, newUid, toFolder]);
  const row = res.rows[0];
  if (row) {
    adjustFolderCounts(accountId, toFolder, 1, row.is_read ? 0 : 1);
  }
  return row ? row.id : null;
}

// An empty sibling insert succeeds only if the destination row is already cached in the COPYUID
// epoch, as when the destination sync wins the race. Sync records the folder's epoch before it
// caches rows. If the source row vanished first, nothing is cached and the caller must compensate.
async function requireCachedCopy(accountId, toFolder, newUid, uidValidity) {
  const { rows } = await query(
    `SELECT 1 FROM messages m JOIN folders f ON f.account_id = m.account_id AND f.path = m.folder
     WHERE m.account_id = $1 AND m.folder = $2 AND m.uid = $3 AND f.uid_validity::text = $4`,
    [accountId, toFolder, newUid, String(uidValidity ?? '')]
  );
  if (!rows.length) throw new Error('Copied message has no cached destination row in its UID epoch');
}

export async function rollbackCopiedMessageOnInsertFailure(
  manager, account, toFolder, newUid, insertError, uidValidity,
) {
  try {
    if (uidValidity == null || !(await manager.permanentDeleteMessage(
      account, newUid, toFolder, { expectUidValidity: uidValidity },
    ))) throw new Error('Cannot safely roll back copy: destination UID validity is unknown or changed');
  } catch (rollbackError) {
    console.error(`Copy rollback failed: account=${account.id} folder=${JSON.stringify(toFolder)} copiedUid=${newUid}: ${extractImapError(rollbackError)}`);
  }
  throw insertError;
}

async function recountFolderRows(accountId, folder) {
  await query(
    `UPDATE folders f
     SET total_count  = (SELECT COUNT(*) FROM messages m WHERE m.account_id = $1 AND m.folder = $2 AND m.is_deleted = false),
         unread_count = (SELECT COUNT(*) FILTER (WHERE m.is_read = false)
                         FROM messages m WHERE m.account_id = $1 AND m.folder = $2 AND m.is_deleted = false)
     WHERE f.account_id = $1 AND f.path = $2`,
    [accountId, folder]
  );
}

async function purgeFolderMessageRows(account, folder) {
  const deleted = await query(
    'DELETE FROM messages WHERE account_id = $1 AND folder = $2 RETURNING thread_key',
    [account.id, folder]
  );
  try {
    await recountFolderRows(account.id, folder);
  } finally {
    notifyMessageRowsDeleted(account, deleted.rows, folder);
  }
  return deleted;
}

// Delete the rows identified by reconcileDeletes' IMAP snapshot and report their thread keys to
// plugins. RETURNING makes the hook reflect only rows that survived the cutoff re-check, not every
// candidate from the earlier SELECT.
async function deleteReconciledMessageRows(account, folder, orphanUids, reconcileStartedAt) {
  const deleted = await query(
    `DELETE FROM messages
     WHERE account_id = $1 AND folder = $2 AND uid = ANY($3::bigint[])
       AND (synced_at IS NULL OR synced_at < $4)
     RETURNING thread_key`,
    [account.id, folder, orphanUids, reconcileStartedAt]
  );
  try {
    await recountFolderRows(account.id, folder);
  } finally {
    notifyMessageRowsDeleted(account, deleted.rows, folder);
  }
  return deleted.rowCount ?? deleted.rows.length;
}

// DB half of removeMessageCopy: delete exactly one folder's copy of a message. Scoped
// to (account_id, uid, folder) — the messages unique key — so sibling rows in other
// folders are never touched. Decrements that folder's counts off the removed row's
// read state. Returns the number of rows removed (0 if it was already gone).
export async function deleteMessageCopyRow(accountId, uid, folder, account = { id: accountId }) {
  const res = await query(
    'DELETE FROM messages WHERE account_id = $1 AND uid = $2 AND folder = $3 RETURNING is_read, thread_key',
    [accountId, uid, folder]
  );
  const row = res.rows[0];
  if (row) {
    await adjustFolderCounts(accountId, folder, -1, row.is_read ? 0 : -1);
  }
  notifyMessageRowsDeleted(account, res.rows, folder);
  return row ? 1 : 0;
}

// Notify label-feed plugins that an ordinary mail mutation changed the messages table outside
// their own periodic tick, so a tick's change-fingerprint can't detect it. Fires the generic
// `sectionsChanged` hook; each active plugin decides whether the change is relevant to its
// labels and broadcasts its own scoped refresh event (GTD broadcasts gtd_sections_updated when
// GTD is enabled — see plugins/gtd/hooks.js). Two kinds of trigger drive it:
//   • an ORDINARY sync/reconcile that DELETED rows the server no longer has (orphan-removal,
//     UIDVALIDITY purge) — dropping a labeled thread's INBOX/label copy; and
//   • a BACKFILL that INSERTED historical rows into a label folder (account remap/toggle
//     reconnect, POST /reindex) — a tick's before==after fingerprint misses rows already written.
// Gated cheaply: when nothing changed we don't even dispatch the hook, so a non-label account
// adds no work on the hot path. No per-row relevance check here: the client debounces refreshes,
// so a harmless over-emit is preferred to a missed one that leaves durable stale section data.
// mgr is injected so plugin handlers stay unit-testable without a live socket server; the hook
// swallows per-plugin errors so an emit failure never disturbs the caller.
export async function emitSectionsChanged(mgr, account, changedCount) {
  if (!(changedCount > 0)) return;
  await pluginRegistry.runHook('sectionsChanged', { mgr, account, changedCount });
}

// The probe has already FETCHed these candidates, excluding phantom SEARCH results.
// Folder membership is identified by account + folder + UID on every provider.
// Message-ID is content/thread metadata: two live UIDs may legitimately share it.
export async function countMissingInboxCopies(account, fetched) {
  if (!fetched.length) return 0;
  const { rows } = await query(
    "SELECT uid FROM messages WHERE account_id = $1 AND folder = 'INBOX' AND uid = ANY($2::bigint[]) AND is_deleted = false",
    [account.id, fetched.map(m => m.uid)]
  );
  const have = new Set(rows.map(r => Number(r.uid)));
  return fetched.filter(m => !have.has(Number(m.uid))).length;
}

// Records the UIDs a backfill asked for and did not get, and says which ones that wrote off: from
// then on they no longer count as missing, so the folder's count stays short of the server's.
// Returns those UIDs. quiet leaves the warning to a caller that logs the event itself, so one
// refused message is one line (#920).
export const WRITTEN_OFF_NOTE = `not counted as missing for the next ${UNFETCHABLE_RETRY_AFTER_MS / 86400000} days`;
export async function noteUnfetchable(account, folder, uids, uidValidity, { quiet = false } = {}) {
  const writtenOff = await recordUnfetchable(account.id, folder, uids, uidValidity);
  if (writtenOff.length && !quiet) {
    console.warn(`Backfill ${logAccount(account)}/${folder}: giving up on UID ${writtenOff.join(', ')}, which the server listed but did not hand over in ${UNFETCHABLE_ATTEMPT_THRESHOLD} attempts; ${WRITTEN_OFF_NOTE}`);
  }
  return writtenOff;
}

// The last thing asked of a message a FETCH left out: no ENVELOPE and no BODYSTRUCTURE, and the
// header block as BODY.PEEK[HEADER] (imapflow's `headers: true`), which never sets \Seen.
const HEADER_ONLY_QUERY = { uid: true, flags: true, internalDate: true, size: true, headers: true };

// imapflow drops, without an error, a FETCH line it cannot parse. QQ sends such lines: it puts a
// Message-ID like <1.JavaMail."a@b"@host> into ENVELOPE with its quotes unescaped. Messages a FETCH
// left out (`ids`: UIDs, or sequence numbers when `uid` is false) are asked for again without
// ENVELOPE, and the envelope is read from their own header block. A message the server gives no
// header block for is still left out.
async function* fetchFromHeaders(client, ids, { uid = true } = {}) {
  for await (const msg of client.fetch(ids.join(','), HEADER_ONLY_QUERY, { uid })) {
    if (!msg.headers?.length) continue;
    yield { ...msg, envelope: envelopeFromHeaders(msg.headers) };
  }
}

// FETCH by sequence number, then the members of `expected` (sequence numbers) the answer left
// out, from their header blocks. A message expunged during the FETCH also goes missing, and its
// sequence number may now be past the end of the folder, which Dovecot-style servers answer with
// BAD. So the second ask goes only up to the folder's size as the connection now has it, and a
// refusal of it is logged rather than failing the sync: everything the first FETCH returned is in,
// and the next sync looks again.
export async function* fetchBySequence(client, range, fetchQuery, expected) {
  const received = new Set();
  for await (const msg of client.fetch(range, fetchQuery)) {
    received.add(msg.seq);
    yield msg;
  }
  const exists = client.mailbox?.exists ?? 0;
  const missing = expected.filter(seq => !received.has(seq) && seq <= exists);
  if (!missing.length) return;
  try {
    yield* fetchFromHeaders(client, missing, { uid: false });
  } catch (err) {
    console.warn(`Header-only refetch of ${missing.length} message(s) by sequence number failed (${err.message}); the next sync looks again`);
  }
}

// Some providers omit otherwise retrievable messages when optional BODYSTRUCTURE /
// headers are requested. Retry only omitted UIDs with the minimum display metadata, and what
// is still omitted from its header block (fetchFromHeaders).
// Fully drain the first FETCH before issuing another command on the same connection.
export async function* fetchBackfillBatch(client, uids, fetchQuery) {
  const requested = new Set(uids);
  const received = new Set();
  for await (const msg of client.fetch(uids.join(','), fetchQuery, { uid: true })) {
    if (!requested.has(msg.uid) || received.has(msg.uid)) continue;
    received.add(msg.uid);
    yield msg;
  }
  const missing = uids.filter(uid => !received.has(uid));
  if (!missing.length) return;
  const retry = new Set(missing);
  for await (const msg of client.fetch(missing.join(','), { uid: true, flags: true, envelope: true }, { uid: true })) {
    if (!retry.has(msg.uid) || received.has(msg.uid)) continue;
    received.add(msg.uid);
    yield msg;
  }
  const last = missing.filter(uid => !received.has(uid));
  if (!last.length) return;
  for await (const msg of fetchFromHeaders(client, last)) {
    if (!retry.has(msg.uid) || received.has(msg.uid)) continue;
    received.add(msg.uid);
    yield msg;
  }
}

export function effectiveSyncIntervalMs(account, requestedMs) {
  const profile = providerProfile(account);
  if (profile.maxSyncIntervalMs) return Math.min(requestedMs, profile.maxSyncIntervalMs);
  return requestedMs;
}

// Delay before each successive account connect at startup, to keep the initial burst under a
// provider's per-IP connection rate limit. The base is per-provider (wide for connection-
// sensitive providers like PurelyMail, 200ms otherwise) and scales up with how many accounts
// are being connected — so a large fleet paces slower — capped at 2x so startup stays bounded.
// This is proactive pacing; the reactive connectCooldownMs backoff still handles a provider
// that refuses despite the spacing. (#218)
export function connectStaggerFor(profile, accountCount) {
  const base = profile?.connectStaggerMs ?? 200;
  const factor = Math.min(1 + Math.max(accountCount, 0) / 25, 2);
  return Math.round(base * factor);
}

// Whether an account's pool holds a connected client that nothing is using: work that must
// not open a NEW login (a body click during a provider refusal window, #474) may still run
// over one of these. Takes the pools map as an argument so it is unit-testable. Pure.
// Whether connectAccount should open a pool connection ahead of the first click. Skipped for
// providers whose body fetches bypass the pool (preferFreshBodyFetch) and for providers that
// punish early extra logins (poolPrewarm: false, e.g. Yahoo's session ceiling, #474). Pure.
export function shouldPrewarmPool(profile) {
  return !profile?.preferFreshBodyFetch && profile?.poolPrewarm !== false;
}

export function hasIdlePooledClient(pools, accountId) {
  const pool = pools.get(accountId);
  if (!pool) return false;
  return pool.clients.some(c => c && c.usable !== false && !pooledClientTokenExpired(c) && !pool.inUse.has(c));
}

// Per-account connection pool for body fetches — avoids TLS handshake on every click
const connectionPools = new Map(); // accountId -> { clients: [], waiting: [] }
// Pooled connections per account, alongside the one persistent IDLE connection, so an
// account's steady-state ceiling is 5. That is Thunderbird's per-server default, it sits
// under Dovecot's mail_max_userip_connections default of 10, and it is above Evolution's
// 3 and offlineimap's advice of never more than 5.
//
// Raised from 2 in the same change that made a full pool queue instead of opening extra
// sockets (#474). The two go together: while the overflow existed the pool size was not a
// ceiling at all, just the point where fan-out began, so a small pool made storms MORE
// likely. Now that it is a real ceiling, 2 would funnel every operation on the account
// through two connections.
export const POOL_SIZE = 4;

// How long an operation waits for a pooled connection before giving up. Kept under the
// body route's 40s deadline (BODY_FETCH_TIMEOUT_MS in routes/mail.js), so a click queued
// behind busy connections gets the route's "account is busy" answer rather than its
// timeout, and is never handed a connection after the route has given up on it. That
// makes it shorter than POOL_STALL_TIMEOUT_MS, at a cost: a caller that queues in the
// first 10s of a stall gives up before the stalled connection closes, so the replacement
// that the next caller grows and then releases cannot serve it.
export const ACQUIRE_TIMEOUT_MS = 35000;

// How long a leased pooled connection may wait on a reply, with nothing arriving, before
// it is closed. imapflow has no per-command timeout. The `commandTimeout` this file
// used to pass is not an imapflow option in any release and was silently ignored, so a
// stalled command held its slot until the 5-minute socketTimeout. With a pool of one
// (Yahoo), every pooled operation on the account failed as busy for that whole time.
// It measures silence, not duration: a long FETCH that keeps receiving data is never cut
// off, and whole-folder writes are already chunked (_chunkedFolderOp). It cannot tell a
// hung server from a slow one, though: a server that sends nothing for this long while it
// works on one command is cut off too. Hence 45s rather than the 30s commandTimeout named:
// a header SEARCH by Message-ID on a cold, large Dovecot mailbox, or a 500-UID Gmail MOVE,
// can be silent for over 30s on a healthy server, and 45s is still far below the 5-minute
// socketTimeout. An upload is different, see appendToFolder.
export const POOL_STALL_TIMEOUT_MS = 45000;

// Retained as a plugin compatibility helper. Ordinary ingestion never relocates a
// cached row by Message-ID; explicit move operations use confirmed folder/UID mappings.
export async function collectRelocateExemptFolders(account) {
  const sets = await pluginRegistry.collectHook('relocateExemptFolders', { account, accountId: account.id });
  return [...new Set(sets.flat().filter(Boolean))];
}

// Strip null bytes that PostgreSQL's UTF-8 encoding rejects (some emails contain them)
function sanitizeStr(str) {
  if (typeof str !== 'string') return str;
  return str.replace(/\0/g, '');
}

// Parse RFC 5322 References header into an ordered array of angle-bracketed Message-IDs.
function parseReferences(refHeader) {
  if (!refHeader) return [];
  return refHeader.match(/<[^>]+>/g) || [];
}

// Strip common reply/forward prefixes (Re:, FW:, AW:, SV:, …) from a subject,
// handling multiple nested levels, and return the lowercase core.
const SUBJECT_PREFIX_RE = /^(?:re|fw|fwd|aw|sv|vs|tr|wg|ant|antw|ref|rif|ynt|odp|vb|atb)\s*:\s*/i;
function normalizeSubject(subject) {
  if (!subject) return '';
  let s = subject.trim();
  let prev;
  do {
    prev = s;
    s = s.replace(SUBJECT_PREFIX_RE, '').trim();
  } while (s !== prev);
  return s.toLowerCase();
}

// Whether a subject starts with a reply or forward prefix that normalizeSubject strips.
function hasReplyPrefix(subject) {
  return typeof subject === 'string' && SUBJECT_PREFIX_RE.test(subject.trim());
}

// A sender that says outright nobody replies to it: no-reply@, noreply@, do-not-reply@,
// donotreply@ and the same with a suffix (no-reply-orders@, noreply+abc@). Anchored at the
// start and free of nested quantifiers, so it stays linear on any input.
const NO_REPLY_LOCAL_RE = /^(?:no|do[-_.]?not)[-_.]?reply(?:[-_.+]|$)/;
function isNoReplySender(address) {
  const s = normalizeAddress(address);
  const at = s.lastIndexOf('@');
  return at > 0 && NO_REPLY_LOCAL_RE.test(s.slice(0, at));
}

// Compute the thread_id for an incoming message.
// Primary: RFC 5322 References / In-Reply-To header chain.
// Fallback: subject normalization when headers are absent (e.g. Outlook RE: replies).
export async function computeThreadId(accountId, messageId, inReplyTo, references, subject, participants = null) {
  if (!messageId) return null;

  // Each id is cut like the Message-ID column, so an oversized one can neither overflow the
  // thread_key btree indexes as a thread id (#892) nor miss its parent's stored, capped Message-ID.
  const candidates = parseReferences(references).map(capHeaderField);
  const parentId = capHeaderField(inReplyTo);
  if (parentId && !candidates.includes(parentId)) candidates.push(parentId);

  if (candidates.length > 0) {
    // Fetch all candidates in one query instead of N sequential lookups.
    // Priority: RFC 5322 root (candidates[0]) > newest ancestor (candidates[last]).
    const rows = await query(
      `SELECT message_id, thread_id FROM messages
       WHERE account_id = $1 AND message_id = ANY($2) AND thread_id IS NOT NULL`,
      [accountId, candidates]
    );

    if (rows.rows.length > 0) {
      const found = new Map(rows.rows.map(r => [r.message_id, r.thread_id]));
      // Prefer the thread root (first Reference per RFC 5322).
      if (found.has(candidates[0])) return found.get(candidates[0]);
      // Otherwise use the most recent ancestor present in the DB (newest→oldest).
      for (let i = candidates.length - 1; i >= 0; i--) {
        if (found.has(candidates[i])) return found.get(candidates[i]);
      }
    }

    // Ancestor referenced but not yet in DB — use the root as a provisional thread_id.
    // When it arrives its thread_id will equal its own message_id, so threads converge.
    // Don't fall through to subject fallback; the header chain takes priority.
    return candidates[0] || messageId;
  }

  // No RFC 5322 threading headers — fall back to subject normalization. This exists for
  // clients that strip References/In-Reply-To from replies, so it must still join a genuine
  // reply from the other party.
  //
  // Subject alone is not enough. Two unrelated automated notifications that happen to share
  // a subject ("Security alert", "Your login") were being merged into one thread (#468), and
  // the same weakness lets a single subject collect hundreds of messages. So a candidate
  // must also share a correspondent: the same sender, or one wrote to the other's sender.
  // A reply from the other party still matches, because that party sent one message and
  // received the other. Two senders who merely wrote to the same address do not.
  //
  // Even a shared correspondent is not enough when it is the same sender (#649). A shop's
  // receipts ("Order Confirmation for ... from ...") or a provider's sign-in alerts arrive
  // from one address with one subject, so each new one joined the last and a single thread
  // collected every receipt for months. A message from the same sender therefore joins only
  // when its subject carries a reply or forward prefix, as a reply to one's own earlier
  // message does. A message from the other side of an exchange joins with or without one.
  //
  // Bulk mail and no-reply senders never use the fallback: they are exactly the mail that
  // repeats a subject, and nobody's message is an answer to them unless it was sent to them.
  // So a bulk or no-reply candidate holds a thread together only for a message addressed to
  // its sender, such as our own header-less "RE:" to a survey or a mailing-list post.
  //
  // Candidates are scanned oldest first and capped. Finding no match simply starts a new
  // thread, which is the safe direction to fail in: a thread that did not merge is a much
  // smaller problem than unrelated mail merged together.
  if (participants?.isBulk === true || isNoReplySender(participants?.fromEmail)) return messageId;
  const normalized = normalizeSubject(subject);
  const replyPrefix = hasReplyPrefix(subject);
  const own = normalized && participants
    ? await ownAddressesFor(accountId, participants.own)
    : new Set();
  const mine = messageParties(participants, own);
  // Nothing to match on when the only party is the account itself.
  if (normalized && (mine.sender || mine.recipients.size > 0)) {
    const candidates = await query(
      `SELECT thread_id, from_email, to_addresses, cc_addresses, is_bulk FROM messages
       WHERE account_id = $1
         AND is_deleted = false
         AND message_id IS DISTINCT FROM $2
         AND thread_id IS NOT NULL
         AND normalized_subject = $3
         AND date > NOW() - INTERVAL '90 days'
       ORDER BY date ASC
       LIMIT $4`,
      [accountId, messageId, normalized, SUBJECT_THREAD_CANDIDATE_LIMIT]
    );
    for (const row of candidates.rows) {
      const theirs = messageParties({
        fromEmail: row.from_email,
        to: parseAddressColumn(row.to_addresses),
        cc: parseAddressColumn(row.cc_addresses),
      }, own);
      if (row.is_bulk === true || isNoReplySender(row.from_email)) {
        if (isExchange(mine, theirs) && mine.recipients.has(theirs.sender)) return row.thread_id;
        continue;
      }
      if (isExchange(mine, theirs) || (replyPrefix && sameSender(mine, theirs))) return row.thread_id;
    }
  }

  return messageId;
}

// How many same-subject candidates the fallback will examine. A subject shared by more
// messages than this is an automated notification, not a conversation.
const SUBJECT_THREAD_CANDIDATE_LIMIT = 200;

function normalizeAddress(entry) {
  const email = typeof entry === 'string' ? entry : entry?.email;
  return String(email || '').trim().toLowerCase();
}

// The sender, and everyone the message was addressed to, with the account's own addresses
// removed. Own addresses appear on everything in the mailbox and so cannot tell one
// correspondent from another.
function messageParties(msg, ownAddresses) {
  const sender = normalizeAddress(msg?.fromEmail);
  const recipients = new Set();
  for (const a of Array.isArray(msg?.to) ? msg.to : []) {
    const v = normalizeAddress(a);
    if (v && !ownAddresses.has(v)) recipients.add(v);
  }
  for (const a of Array.isArray(msg?.cc) ? msg.cc : []) {
    const v = normalizeAddress(a);
    if (v && !ownAddresses.has(v)) recipients.add(v);
  }
  return { sender: sender && !ownAddresses.has(sender) ? sender : '', recipients };
}

// The two ways two messages can be part of the same correspondence: the same sender, or an
// exchange, where one wrote to the other's sender. The subject fallback accepts an exchange
// alone but the same sender only with a reply prefix (#649).
//
// An exchange needs two different senders. Bulk senders often address a message to
// themselves and BCC everyone, and without this every such message would count as answering
// the one before it.
//
// A shared RECIPIENT deliberately does not count. Two unrelated senders writing to the same
// third-party address have that address in common, and that happens constantly: mail
// forwarded from an old address, a catch-all domain, a mailing list, anything BCC'd. Treating
// it as a link is what let four unrelated "storage full" notices, all addressed to the same
// forwarded address, stay in one thread even after #468 was supposedly fixed.
function sameSender(a, b) {
  return Boolean(a.sender) && a.sender === b.sender;
}

function isExchange(a, b) {
  if (a.sender === b.sender) return false;
  if (a.sender && b.recipients.has(a.sender)) return true;
  if (b.sender && a.recipients.has(b.sender)) return true;
  return false;
}

// "Own" has to include the account's aliases, not just its login address. An alias is
// typically a shared address like support@, which is exactly where unrelated automated mail
// lands; leaving it in would let it act as the shared correspondent and merge that mail back
// together, reintroducing #468 for alias users.
//
// Only the subject fallback needs this, and that runs for a minority of messages, so the
// lookup is lazy and memoized rather than loaded on every sync. A stale entry can only mean
// an alias added in the last few minutes is not yet excluded.
const OWN_ADDRESS_TTL_MS = 5 * 60 * 1000;
const ownAddressCache = new Map();

async function ownAddressesFor(accountId, primaryAddress) {
  const cached = ownAddressCache.get(accountId);
  if (cached && Date.now() - cached.at < OWN_ADDRESS_TTL_MS) return cached.addresses;

  const addresses = new Set();
  const add = (v) => {
    const s = String(v || '').trim().toLowerCase();
    if (s) addresses.add(s);
  };
  add(primaryAddress);
  try {
    for (const addr of await getAccountAddresses(accountId)) add(addr);
  } catch (err) {
    // Falling back to the primary address alone only costs alias precision, so this must
    // not stop a message being threaded at all.
    logger.warn(`Alias lookup failed while threading for account ${accountId}: ${err.message}`);
  }
  ownAddressCache.set(accountId, { at: Date.now(), addresses });
  return addresses;
}

// to_addresses / cc_addresses are JSONB; pg returns them parsed, but a legacy row may hold
// a JSON string.
function parseAddressColumn(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

// Ensure OAuth token is fresh before connecting
export async function ensureFreshToken(account) {
  const refreshers = { microsoft: refreshMicrosoftToken, google: refreshGoogleToken };
  const refresh = refreshers[account.oauth_provider];
  if (!refresh) return account;
  if (!account.oauth_token_expiry) return account;
  const expiry = new Date(account.oauth_token_expiry);
  const now = new Date();
  // Refresh if token expires within 5 minutes
  if (expiry - now < 5 * 60 * 1000) {
    console.log(`Refreshing ${account.oauth_provider} token for ${logAccount(account)}`);
    try {
      // Into the caller's object as well: an interval or IDLE listener keeps it, and with the
      // old expiry every later caller would refresh again, with a refresh token Microsoft has
      // since rotated away.
      account = Object.assign(account, await refresh(account));
      clearRefreshFailure(account.id);
      noteFreshToken(account.id);
    } catch (err) {
      console.error(`Token refresh failed for ${logAccount(account)}:`, err.message);
      // A refresh that cannot succeed by retrying (expired or revoked grant, rejected app) is
      // remembered so the connection failure it causes is reported as this, not as the bare
      // "AUTHENTICATE failed." that follows. The stored token is still tried: it may be valid.
      if (err.accountErrorCode) noteRefreshFailure(account.id, { code: err.accountErrorCode, detail: err.message });
    }
  }
  return account;
}

// resolved comes from resolveForConnection(), which limits sockets to the validated
// address set so DNS rebinding cannot change the target between validation and connect.
// policy: result of getConnectionPolicy() — gates TLS verification override.
export function makeClientCfg(account, resolved, { enableIdle = false, policy = {}, idleKeepaliveMs } = {}) {
  if (!policy.allowInsecureTls && !account.imap_tls) {
    throw new Error('Plain-text IMAP is not allowed: admin must enable "Allow insecure TLS"');
  }
  const skipTls = policy.allowInsecureTls && !!account.imap_skip_tls_verify;
  const tlsOpts = { rejectUnauthorized: !skipTls };
  // Keep the original hostname for TLS authentication while Node connects only to the
  // prevalidated addresses and moves to the next candidate when one is unreachable.
  if (resolved.servername) tlsOpts.servername = resolved.servername;
  if (resolved.lookup && resolved.servername) {
    tlsOpts.lookup = resolved.lookup;
    tlsOpts.autoSelectFamily = true;
    tlsOpts.autoSelectFamilyAttemptTimeout = 1000;
  }
  const cfg = {
    host: resolved.lookup && resolved.servername ? resolved.servername : resolved.host,
    port: account.imap_port,
    secure: account.imap_tls,
    auth: { user: account.auth_user, pass: decrypt(account.auth_pass) },
    logger: false,
    tls: tlsOpts,
    // No per-command timeout here: imapflow has none (a `commandTimeout` key is silently
    // ignored). Its TCP keepalive can catch a peer that has vanished, but a server that
    // reads a command and never answers is bounded only by socketTimeout, 5 minutes of
    // silence. A caller that cannot wait that long needs a deadline of its own, like the
    // sync wall-clock races, folderStatus's STATUS race and POOL_STALL_TIMEOUT_MS.
  };
  // Targeted ENABLE opt-out for servers whose IMAP4rev2 is broken (#472: Strato answers
  // UID SEARCH ALL with an empty ESEARCH once IMAP4rev2 is enabled). Profile-driven so
  // every connection kind — persistent, pool, backfill, probe — behaves identically.
  if (providerProfile(account).disableIMAP4rev2) cfg.disableIMAP4rev2 = true;
  // Auto-IDLE: ImapFlow re-enters IDLE automatically between commands so the
  // server can push EXISTS notifications immediately when new mail arrives.
  // Only enable on sync connections (not pool/backfill/snippet clients) to
  // avoid interfering with body-fetch pipelines.
  // Connection-sensitive providers (e.g. PurelyMail) need IDLE re-issued more often than the
  // 25-min default or the socket goes half-open ("deaf"); idleKeepaliveMs overrides it.
  if (enableIdle) cfg.maxIdleTime = idleKeepaliveMs || 25 * 60 * 1000;
  // maxIdleTime governs how long an IDLE lasts once started; autoIdleDelay governs whether it
  // starts at all. ImapFlow arms IDLE only after this much quiet, and its default is 15000ms —
  // exactly the fastest sync interval the settings UI offers. On a 15s interval each tick left
  // the connection quiet for ~14.9s, clearing the arming timer ~100ms before it fired, so IDLE
  // never started on ANY account and every provider was silently reduced to polling. (Zoho was
  // the only one to complain: it drops a non-IDLE session after ~295s, producing an endless
  // reconnect loop.) MUST stay below MIN_SYNC_INTERVAL_MS — see the makeClientCfg tests.
  if (enableIdle) cfg.autoIdleDelay = AUTO_IDLE_DELAY_MS;
  // OAuth2 XOAUTH2 for Gmail and Microsoft
  if ((account.oauth_provider === 'google' || account.oauth_provider === 'microsoft')
      && account.oauth_access_token) {
    cfg.auth = {
      user: account.auth_user || account.email_address,
      accessToken: decrypt(account.oauth_access_token),
    };
  }
  return cfg;
}

// How long a reused pooled session gets to answer the NOOP that brings its view current.
export const POOL_REFRESH_TIMEOUT_MS = 10000;

// Bring a long-lived session's view of its selected mailbox up to date.
//
// A server only has to report changes to the selected mailbox in response to a command, and
// Yahoo reports none otherwise. Measured on a live account: a session with INBOX selected kept
// its SELECT-time message count and unread count through new mail and through read-state
// changes made from other sessions, and STATUS of that same mailbox returned the frozen numbers
// too. It also answered UID STORE on a message delivered since the SELECT with OK while
// changing nothing, because that session had never been told the UID exists. One NOOP
// delivered the pending EXISTS and FETCH responses, and everything after it was correct.
//
// Throws when the session cannot answer, so nothing acts on a view that may be stale.
export async function refreshSelectedMailbox(client) {
  let ok;
  try { ok = await client.noop(); } catch { ok = false; }
  if (ok === false) throw new Error('IMAP session refresh (NOOP) failed');
}

// A reused session keeps whatever view it had when the last caller released it, so it is
// refreshed before a new caller gets it. Without this a folder STATUS returned the frozen
// counts, and a flag STORE or a MOVE silently missed mail delivered since. A session with no
// mailbox selected needs nothing: its next SELECT reads current state.
async function handOutPooledClient(pool, client) {
  if (!client.mailbox) return client;
  try {
    await raceTimeout(refreshSelectedMailbox(client), POOL_REFRESH_TIMEOUT_MS, 'Pooled session refresh');
    return client;
  } catch (err) {
    // A failed or timed-out NOOP may still be in flight, so the session must not go back to
    // the pool idle. Take it out, close it, and let a waiter have any other free session.
    pool.inUse.delete(client);
    pool.clients = pool.clients.filter(c => c !== client);
    try { client.close(); } catch { /* already closed */ }
    drainWaiters(pool);
    throw err;
  }
}

// Whether imapflow can no longer use this session: closed, logged out, or its socket gone.
// Such a session normally leaves the pool through its 'close' event. #832 shows one that did
// not: reconcile was handed the same dead session every hour for three days, and because it
// catches each folder's error itself, withFreshClient never saw a throw to evict it on. So the
// pool also checks for itself. Only explicit signals count, so a client that does not expose
// these fields is taken as live. Exported for imapPool.test.js.
export function isPooledClientDead(client) {
  if (!client) return true;
  if (client.usable === false || client.isClosed === true) return true;
  if (client.states && client.state === client.states.LOGOUT) return true;
  return client.socket?.destroyed === true;
}

// Exchange Online ends an IMAP session when the OAuth token it logged in with expires: the next
// command fails with "Connection not available" (BYE, a few minutes after expiry). A pooled
// session outlived it, so once an hour, 8 minutes after the token refresh, the folder-status pass
// on a Microsoft account failed and its counts waited out a backoff (#875 put that pass on the
// pool). A session logged in with such a token is therefore retired a minute before the token
// expires, by acquirePooledClient, which logs in again with the refreshed one at once. Only there:
// a session handed back to a queue (drainWaiters) is not retired, since nothing would replace it
// and the queued request would wait out ACQUIRE_TIMEOUT_MS; it prefers a session with time left
// and otherwise takes it as before. Nor is it "dead" (isPooledClientDead): it still works, and
// reconcile must not give up its folders over it. Gmail keeps an XOAUTH2 session past its token's
// expiry, so only Microsoft logins are stamped (loginTokenExpiry).
export const POOL_TOKEN_MARGIN_MS = 60_000;
export function pooledClientTokenExpired(client, now = Date.now()) {
  const expiry = client?.mfLoginTokenExpiry;
  return typeof expiry === 'number' && now >= expiry - POOL_TOKEN_MARGIN_MS;
}
// When a session logged in with `account`'s token must be retired, or null when it need not be.
// A token already inside the margin (its refresh failed, and it still logged in) is not stamped:
// stamped, the session would be retired on the next acquisition and every request would log in
// again until the token stopped working. Such a session lives until the server ends it, as before.
export function loginTokenExpiry(account, now = Date.now()) {
  if (account?.oauth_provider !== 'microsoft' || !account.oauth_token_expiry) return null;
  const at = new Date(account.oauth_token_expiry).getTime();
  return Number.isFinite(at) && at - POOL_TOKEN_MARGIN_MS > now ? at : null;
}

// Takes dead sessions out of the pool and closes them, so they stop counting toward its cap.
function pruneDeadPooledClients(pool, { retireExpired = false } = {}) {
  const dead = pool.clients.filter(c => !pool.inUse.has(c)
    && (isPooledClientDead(c) || (retireExpired && pooledClientTokenExpired(c))));
  if (!dead.length) return;
  pool.clients = pool.clients.filter(c => !dead.includes(c));
  for (const c of dead) { try { c.close(); } catch { /* already closed */ } }
}

function drainWaiters(pool) {
  pruneDeadPooledClients(pool);
  while (pool.waiters.length > 0) {
    const idle = pool.clients.filter(c => !pool.inUse.has(c));
    const free = idle.find(c => !pooledClientTokenExpired(c)) || idle[0];
    if (!free) break;
    const entry = pool.waiters.shift();
    clearTimeout(entry.timer);
    pool.inUse.add(free);
    entry.resolve(free);
  }
}

// The pool grow below is a fresh AUTHENTICATE, and #474's provider refuses those while
// happily serving sessions that already exist — so the grow must honor the manager's
// secondary backoff. The pool lives at module scope and the backoff lives on the
// ImapManager instance; the manager registers its callbacks here at construction (round 5:
// reconcile rides the pool, and its refused grow was retried every sync tick, ~5 doomed
// logins/hr that neither checked nor armed any ladder). Defaults are permissive so
// imapPool.test.js can exercise the pool without a manager.
const poolSecondaryGate = {
  isBlocked: () => null,   // (accountId) -> active cooldown | null
  noteRefusal: () => {},   // (account) -> void; arms the secondary ladder
  clearCooldown: () => {}, // (account) -> void; an ACCEPTED grow login is the ladder's clear signal
};
export function registerPoolSecondaryGate(gate) { Object.assign(poolSecondaryGate, gate); }

// Exported for imapPool.test.js, which pins how many connections a stalled pool opens.
//
// `background` work (body prefetch) leaves the last idle session to the user: it takes one only
// while another stays idle, and otherwise opens a session of its own while the pool may grow, so
// the prefetch pays for the login rather than the click that follows it. A click on a generic
// IMAP account right after its list loaded used to queue behind the prefetch that list started
// and wait out a fresh login (0.7 s alone, 1.4 s behind the prefetch). At the ceiling, or while
// the provider refuses logins, it takes the last idle session as before rather than wait, so it
// queues only when nothing is idle at the ceiling. A background grow that fails transiently is
// retried by fetchMessageBody on a fresh login, so it can cost two logins (never while the backoff
// is armed, which stops the grow).
export async function acquirePooledClient(account, { background = false } = {}) {
  const id = account.id;
  if (!connectionPools.has(id)) {
    connectionPools.set(id, { clients: [], inUse: new Set(), waiters: [], pending: 0 });
  }
  const pool = connectionPools.get(id);
  const poolCap = Math.min(POOL_SIZE, providerProfile(account).poolSize ?? POOL_SIZE);

  // Find an idle client, never a dead one (#832), nor one whose login token is about to end the
  // session, as long as this acquisition can grow a replacement below. While the provider is
  // refusing logins the session is kept: it still works for a few minutes, and nothing could
  // replace it.
  pruneDeadPooledClients(pool, { retireExpired: !poolSecondaryGate.isBlocked(id) });
  const idleClients = pool.clients.filter(c => !pool.inUse.has(c));
  const leaveForUser = background && idleClients.length === 1
    && pool.clients.length + pool.pending < poolCap && !poolSecondaryGate.isBlocked(id);
  const idle = leaveForUser ? null : idleClients[0];
  if (idle) {
    pool.inUse.add(idle);
    return handOutPooledClient(pool, idle);
  }

  // Grow pool if under limit — refresh token before creating a new connection
  // `pending` counts connects that have been authorized but have not pushed a client yet.
  // Without it the ceiling is advisory: this function checks the length, then awaits a token
  // refresh, a host resolve and a connect, so callers arriving together all pass the check
  // before any of them has pushed. Measured at 12 sockets against a POOL_SIZE of 4. The
  // ceiling is the safety property #474 introduced, so it has to hold under concurrency.
  // Per-provider clamp. Yahoo refuses logins past a small per-account session ceiling
  // (#474), so a provider profile may cap its pool below the global size; anything the
  // clamp turns away waits in the queue below exactly like a full pool.
  if (pool.clients.length + pool.pending < poolCap) {
    // A grow is a fresh AUTHENTICATE. While the secondary backoff is armed the provider is
    // refusing exactly that, so fail fast with the same typed error fetchMessageBody's gate
    // uses instead of paying a doomed login. Reuse of an EXISTING session (the idle-client
    // branch above, or waiting below when the pool is full) stays allowed — established
    // sessions are the one thing #474's provider keeps serving. The wording deliberately
    // does not match isConnectionRefusal, so surfacing it can never re-arm the backoff.
    const growBlocked = poolSecondaryGate.isBlocked(id);
    if (growBlocked) {
      const gateErr = new Error('Mail server is limiting connections for this account');
      gateErr.providerRefusing = true;
      gateErr.retryAfterMs = Math.max(0, growBlocked.until - Date.now());
      throw gateErr;
    }
    pool.pending += 1;
    try {
      const freshAccount = await ensureFreshToken(account);
      const { resolved, policy } = await resolveAccountHost(freshAccount);
      // Connect with the shared IPv4-fallback helper (#382); it attaches the #360 handshake-error
      // listener and recovers from a stalled IPv6 handshake by retrying IPv4-only.
      const client = await connectImapClient(freshAccount, resolved, { policy }, 30000, 'IMAP pool connect');
      // The token this session logged in with, for pooledClientTokenExpired.
      const tokenExpiry = loginTokenExpiry(freshAccount);
      if (tokenExpiry != null) client.mfLoginTokenExpiry = tokenExpiry;
      // In the pool and not handed out: an idle timeout then is routine (connectImapClient).
      client.mfPooledIdle = () => {
        const p = connectionPools.get(id);
        return Boolean(p) && p.clients.includes(client) && !p.inUse.has(client);
      };
      // Remove from pool immediately when the server closes the socket, then
      // wake any waiters so they can claim another idle connection if one exists.
      client.on('close', () => {
        const p = connectionPools.get(id);
        if (p) {
          p.clients = p.clients.filter(c => c !== client);
          p.inUse.delete(client);
          drainWaiters(p);
        }
      });
      pool.clients.push(client);
      pool.inUse.add(client);
      // The provider ACCEPTED this login — the whole signal the secondary ladder tracks
      // (same reasoning as _withCountClient's clear-on-login).
      poolSecondaryGate.clearCooldown(freshAccount);
      return client;
    } catch (err) {
      // A refused or throttle-shaped grow arms the shared secondary ladder like every other
      // secondary login (auth-failure included: Yahoo phrases its throttle as
      // [AUTHENTICATIONFAILED] on an account whose credentials are fine, #474). Marked on
      // the error so a caller that arms on refusal text (body prefetch) does not count the
      // same event twice.
      const detail = extractImapError(err);
      if (isConnectionRefusal(detail) || isAuthFailure(detail)) {
        poolSecondaryGate.noteRefusal(account);
        err.secondaryBackoffArmed = true;
      }
      throw err;
    } finally {
      // Released whether the connect succeeded or threw; a failed attempt must not leave a
      // phantom reservation that permanently shrinks the pool.
      pool.pending -= 1;
      // Deliberately NOT waking a waiter to attempt its own grow here. drainWaiters only
      // hands out a client that already exists, so after a failed grow there is nothing to
      // hand out, and a review flagged the resulting wait as starvation. Letting waiters
      // retry the grow would mean a fresh connect attempt per waiter against a provider that
      // just refused us, which is the storm pattern #474 exists to stop. They instead wait
      // out ACQUIRE_TIMEOUT_MS and fail with poolExhausted, which the caller surfaces as
      // "account busy, try again" without adding load. A release or a successful grow
      // elsewhere still wakes them through releasePooledClient.
    }
  }

  // Pool full — wait for a slot. drainWaiters hands the next freed connection to the
  // head of this queue, so the pool degrades into a queue rather than into more sockets.
  //
  // This used to open a temporary connection after 10 seconds instead of waiting, which
  // is what #474 is. Two stalled body fetches were enough: every operation queued behind
  // them (mark-read, bulk-read, a folder status cycle that queues one per folder, pool
  // pre-warm) gave up after 10s and opened its own login, so demand became sockets with
  // nothing bounding the count. Providers answer that by refusing everything, which is
  // why the reported failure was not confined to the fetches that stalled.
  //
  // Every mature client queues or blocks here instead: Thunderbird queues the URL,
  // Evolution waits on a condition variable, offlineimap blocks on a bounded semaphore.
  // RFC 2683 3.1.1 asks clients not to open extra connections to the same mailbox.
  const handedOver = new Promise((resolve, reject) => {
    const entry = { resolve, reject, timer: null };
    entry.timer = setTimeout(() => {
      pool.waiters = pool.waiters.filter(w => w !== entry);
      // Give up on the operation rather than on the limit. Usually the account is
      // saturated. A connection closed under the queue (by POOL_STALL_TIMEOUT_MS, say)
      // frees a slot without serving anyone, since only a release hands a connection
      // over, so a waiter can also end up here while the pool is below its cap.
      const err = new Error('IMAP connections busy, please retry');
      err.poolExhausted = true;
      reject(err);
    }, ACQUIRE_TIMEOUT_MS);
    pool.waiters.push(entry);
  });
  return handedOver.then(client => handOutPooledClient(pool, client));
}

export function releasePooledClient(account, client) {
  const pool = connectionPools.get(account.id);
  // close(), not logout(), for the same reason as every other teardown here: a wedged
  // LOGOUT holds the socket until TCP death, and these connections count against the
  // provider's per-account limit the whole time.
  if (!pool) { try { client.close(); } catch { /* already closed */ } return; }
  pool.inUse.delete(client);
  // If this client isn't in our pool (was a temp or already evicted on error),
  // log it out. logout() is async — must use .catch() not try/catch.
  if (!pool.clients.includes(client)) {
    try { client.close(); } catch { /* already closed */ }
  } else {
    drainWaiters(pool);
  }
}

export function evictPool(accountId) {
  const pool = connectionPools.get(accountId);
  if (!pool) return;
  for (const c of pool.clients) { try { c.close(); } catch { /* already closed */ } }
  const evictErr = new Error('IMAP pool evicted');
  for (const entry of pool.waiters) { clearTimeout(entry.timer); entry.reject(evictErr); }
  connectionPools.delete(accountId);
}

// Puts POOL_STALL_TIMEOUT_MS on the socket for the length of a lease, then restores the
// normal timeout. Only while leased, because an unused pooled connection needs the long
// value: imapflow closes an idle session with no mailbox selected (the pre-warmed one,
// or one that only ran STATUS) when the timer fires, and a short timer there would cost
// a fresh login each time on providers that ration them (#474).
// When the timer fires, imapflow sends a NOOP if the session is quiet for a reason (a held
// lock, an open download, IDLE) and no command is waiting on a reply; otherwise it closes
// the connection. That includes a FETCH held up by its own loop body: imapflow stops
// reading while the body works on a row, so a body busy for 45s loses the connection.
// client.socket and client.socketTimeout are imapflow internals: without them this does
// nothing, and imapPoolStall.test.js runs a real ImapFlow so an upgrade that moves them
// fails there.
function guardPoolLease(client) {
  const socket = client.socket;
  const idleMs = client.socketTimeout;
  const lease = { stalled: false, end() {} };
  if (typeof socket?.setTimeout !== 'function' || !Number.isFinite(idleMs)) return lease;
  const onError = (err) => { if (err?.code === 'ETIMEOUT') lease.stalled = true; };
  client.on('error', onError);
  socket.setTimeout(POOL_STALL_TIMEOUT_MS);
  lease.end = () => {
    client.off('error', onError);
    if (!socket.destroyed) socket.setTimeout(idleMs);
  };
  return lease;
}

// The accounts whose pooled session the current async work holds (see withFreshClient).
const pooledHolds = new AsyncLocalStorage();

// No pooled session of the account is free and none can be added.
function poolIsFull(account) {
  const pool = connectionPools.get(account.id);
  if (!pool || hasIdlePooledClient(connectionPools, account.id)) return false;
  return pool.clients.length + (pool.pending || 0) >= Math.min(POOL_SIZE, providerProfile(account).poolSize ?? POOL_SIZE);
}

// Exported for imapPoolStall.test.js. stallTimeout: false keeps the lease on the normal
// timeout, for an operation the stall timer cannot judge (appendToFolder).
export async function withFreshClient(account, fn, { stallTimeout = true, background = false } = {}) {
  // Work that already holds this account's pooled session and asks for another while the pool
  // is full would wait for itself: the session is released only when that work finishes. With
  // a pool of one (Yahoo, Zoho) this is certain. The folder integrity pass holds the pooled
  // session, and new INBOX mail it takes in runs the inbox rules, whose
  // move then waited out ACQUIRE_TIMEOUT_MS and failed as busy, leaving the mail unfiled.
  // Such a nested request gets a one-off login instead, closed when it is done.
  if (pooledHolds.getStore()?.has(account.id) && poolIsFull(account)) {
    return withFreshLogin(account, fn);
  }
  const client = await acquirePooledClient(account, { background });
  const lease = stallTimeout ? guardPoolLease(client) : { stalled: false, end() {} };
  try {
    const held = new Set(pooledHolds.getStore() || []);
    held.add(account.id);
    return await pooledHolds.run(held, () => fn(client));
  } catch (err) {
    // On error, evict this client from pool so next call gets a fresh one.
    // Do not logout here — releasePooledClient in finally detects the client is
    // no longer in pool.clients and calls logout exactly once.
    // drainWaiters here so any queued caller gets an idle slot immediately rather
    // than waiting the full 10-second overflow timeout.
    const pool = connectionPools.get(account.id);
    if (pool) {
      pool.inUse.delete(client);
      pool.clients = pool.clients.filter(c => c !== client);
      drainWaiters(pool);
    }
    // A command cut off by the stall timeout rejects with imapflow's 'Connection not
    // available', which isConnectionRefusal reads as the provider refusing us, so callers
    // such as the body prefetch would arm the refusal backoff. Name it for what was
    // measured instead: nothing arrived, which a slow server or a busy fetch loop body
    // causes as well as a hung one. 'timed out' is also what fetchMessageBody retries on a
    // fresh login.
    if (lease.stalled) {
      throw new Error(`IMAP command timed out: nothing received for ${POOL_STALL_TIMEOUT_MS / 1000}s`, { cause: err });
    }
    throw err;
  } finally {
    lease.end();
    // Work that catches its own errors (reconcile's per-folder loop) returns normally from a
    // session that died under it, so the catch above never evicts it. Check before it goes back
    // idle: releasePooledClient closes a client that is no longer in the pool (#832).
    if (isPooledClientDead(client)) {
      const pool = connectionPools.get(account.id);
      if (pool) pool.clients = pool.clients.filter(c => c !== client);
    }
    releasePooledClient(account, client);
  }
}

// Like withFreshClient, but bypasses the pool entirely: it opens a BRAND-NEW IMAP login,
// runs fn(client), and tears it down. Used as the body-fetch retry path. When a pooled
// connection returns nothing for a recently-arrived UID (the PurelyMail "frozen view"
// symptom, where every existing session — persistent or pooled — shares a stale mailbox
// snapshot), only a fresh login reliably sees the message. A pool retry could instead
// grab a second frozen connection and return a blank body, so the retry must be genuinely
// fresh. Not pooled itself — a body fetch is user-initiated and infrequent, so the
// one-off login cost is acceptable for guaranteed correctness.
async function withFreshLogin(account, fn) {
  const fresh = await ensureFreshToken(account);
  const { resolved, policy } = await resolveAccountHost(fresh);
  const client = await connectImapClient(fresh, resolved, { policy }, 30000, 'IMAP fresh-login connect');
  try {
    return await fn(client);
  } finally {
    // close() (not logout()): destroys the socket and aborts a still-pending connect()
    // left running by the race timeout, so a slow login can't leak a session.
    try { client.close(); } catch { /* already closed */ }
  }
}

// Create a mailbox idempotently and report its REAL server path. The name is handed to
// imapflow as an array (split on the '/' the GTD config uses for nesting) so imapflow
// joins the segments with the account's hierarchy delimiter: ['Work', 'Todo'] becomes
// 'INBOX.Work.Todo' on a '.'-delimited Dovecot/Courier server and 'Work/Todo' on a flat
// one (Gmail, modern Fastmail) — no delimiter guessing or hand-joining a hardcoded '/'
// here. The personal-namespace prefix is applied unconditionally by imapflow's
// normalizePath either way (array or bare string); the array form's only job is
// delimiter-correct joining for multi-segment/custom names. imapflow's CREATE treats
// ALREADYEXISTS (RFC 5530) as { created:false } with
// the normalized path rather than throwing, so an already-present folder (including one
// that differs only by case on a case-insensitive server) is reported as "not created
// now" with its real path; a server that instead rejects a duplicate with a plain NO
// ("mailbox already exists") is caught by the responseText/serverResponseCode check below
// and likewise reported as already-there. Any other failure propagates. Returns
// { path, created }. Extracted (like
// insertCopiedSibling) so the namespace / already-exists matrix is unit-testable with a
// mock client and no live pool.
// resolvePath (default off) makes the already-exists branches resolve the server's real
// casing via a LIST. Callers that PERSIST the returned path set it (folder create/ensure,
// snooze), since wrong casing there is durable; classify discards it and skips the LIST.
export async function ensureMailbox(client, path, { resolvePath = false } = {}) {
  const requested = String(path);
  // A flat-namespace server (personal-namespace delimiter null/empty) cannot represent a
  // nested path: imapflow joins the segments with delimiter||'' and would silently turn
  // "Projects/Todo" into "ProjectsTodo". Fail loudly so the ensure route reports it per
  // folder. Only guard when the namespace is known to be flat; an unfetched namespace
  // (undefined — e.g. a bare test client) is left to imapflow.
  if (requested.includes('/') && client.namespace && !client.namespace.delimiter) {
    throw new Error('server does not support folder hierarchy');
  }
  try {
    const res = await client.mailboxCreate(requested.split('/'));
    if (res?.created === true) return { path: res.path || requested, created: true };
    // Already exists (imapflow caught ALREADYEXISTS): res.path is the requested casing.
    const known = res?.path || requested;
    return { path: resolvePath ? await resolveServerFolderCasing(client, known) : known, created: false };
  } catch (err) {
    // imapflow throws with err.message fixed to the generic 'Command failed' (see
    // lib/imap-flow.js's NO/BAD tagged-response handling); the server's actual text lands
    // in err.responseText and, when the server sends an RFC 5530 response code, the parsed
    // code lands in err.serverResponseCode (set by lib/tools.js's enhanceCommandError). Check
    // those first; fall back to err.message for non-imapflow error shapes (e.g. in tests).
    const code = (err.serverResponseCode || '').toLowerCase();
    const text = (err.responseText || err.message || '').toLowerCase();
    const alreadyExists = code === 'alreadyexists' || text.includes('alreadyexists') || text.includes('already exists');
    if (!alreadyExists) {
      throw err;
    }
    // A plain-NO already-exists carries no server path. The path is the one the CREATE asked
    // for, as imapflow spelled it (createdPathFor): returning the bare requested name gave
    // 'Reading/Later' for a server whose folder is 'Reading.Later', and a COPY into that path
    // failed on every run after the folder was created (D#751).
    const known = createdPathFor(client, requested);
    return { path: resolvePath ? await resolveServerFolderCasing(client, known) : known, created: false };
  }
}

// The path imapflow's CREATE used for `requested`, by its normalizePath (lib/tools.js): the
// '/'-separated segments joined with the namespace delimiter, under the namespace prefix, INBOX
// as itself. A client whose namespace is not known (a bare test client) keeps the name as given.
export function createdPathFor(client, requested) {
  const namespace = client?.namespace;
  if (!namespace) return requested;
  const path = requested.split('/').join(namespace.delimiter || '');
  if (path.toUpperCase() === 'INBOX') return 'INBOX';
  if (namespace.prefix && !path.startsWith(namespace.prefix)) return namespace.prefix + path;
  return path;
}

// Resolve the server's REAL casing for a mailbox that already exists, by case-insensitive
// lookup against the folder LIST. On a case-insensitive server "TODO" can already exist when
// "Todo" was requested; imapflow's already-exists result echoes the REQUESTED casing, which,
// if persisted (planGtdFolderPersist), never case-matches the synced rows' folder value and
// silently zeroes the state. An exact match wins: a case-sensitive server can hold both
// "Snoozed" and a user's own "snoozed", and the CREATE collided with the exact one.
// Best-effort: any list failure (or a client without list) falls back to the caller's known
// path — never throws.
async function resolveServerFolderCasing(client, knownPath) {
  if (typeof client.list !== 'function') return knownPath;
  try {
    const wanted = knownPath.toLowerCase();
    const boxes = await client.list();
    const list = Array.isArray(boxes) ? boxes : [];
    const match = list.find(b => b?.path === knownPath)
      || list.find(b => (b?.path || '').toLowerCase() === wanted);
    return match?.path || knownPath;
  } catch {
    return knownPath;
  }
}

// Decide the outcome of a bulk move whose UIDPLUS map was unavailable, from what a follow-up
// UID SEARCH found. `remainingUids` are the requested UIDs still present in the source after the
// move; `destArrived` is the count of new UIDs that landed in the destination (null when that
// check could not run). Returns which UIDs to treat as succeeded/failed and the inferred number of
// stale UIDs. It never maps them to destination UIDs: see pairMovedCopies.
//
// The #407 case: some servers (e.g. Dovecot/PurelyMail) return NO uidMap when the batch contains
// a stale UID, so afterwards every requested UID is absent from the source — the moved ones
// because they moved, the stale one because it was never there — and source-absence alone cannot
// tell them apart. When fewer messages arrived in the destination than left the source, a stale
// UID is in the batch, so the WHOLE batch is reported failed (nothing is deleted or misfiled
// locally; the next sync reconciles) rather than guessing which UID was stale and losing the rest.
//
// `presentBefore`, the UIDs a FETCH found in the source just before the move, tells them apart
// exactly, and replaces the count: a UID that was not there is stale and failed, one that was
// there and left moved. The count alone can be fooled, because whatever else reaches the
// destination meanwhile (new mail, another client's move, another move of ours) arrives in the
// same UID range and makes up for a stale UID.
export function classifyMoveBySearch(uids, remainingUids, destArrived, presentBefore = null) {
  // Total in the non-array case as well. The caller guards this and logs, but search() can
  // resolve to undefined or false rather than throwing, and this function moves mail: any
  // future caller that forgets must not silently read a non-array as "the source is empty",
  // which would mean the whole batch moved. Report everything failed and let the next sync
  // reconcile, matching the caller's own failed-search path.
  if (!Array.isArray(remainingUids)) {
    return { succeeded: [], failed: uids.slice(), staleCount: null };
  }
  const remaining = new Set(remainingUids.map(Number));
  const gone = uids.filter(u => !remaining.has(Number(u)));
  const stillPresent = uids.filter(u => remaining.has(Number(u)));
  if (!gone.length) {
    return { succeeded: [], failed: uids.slice(), staleCount: 0 };
  }
  if (presentBefore) {
    const moved = gone.filter(u => presentBefore.has(Number(u)));
    const stale = gone.filter(u => !presentBefore.has(Number(u)));
    return { succeeded: moved, failed: uids.filter(u => !moved.includes(u)), staleCount: stale.length };
  }
  if (destArrived == null) {
    return { succeeded: gone, failed: stillPresent, staleCount: null };
  }
  if (destArrived < gone.length) {
    return { succeeded: [], failed: uids.slice(), staleCount: gone.length - destArrived };
  }
  return { succeeded: gone, failed: stillPresent, staleCount: 0 };
}

const bareMessageId = id => String(id ?? '').replace(/[<>]/g, '').trim();

// Whether a server copy's Message-ID is the one its row stored. Rows keep the envelope's
// Message-ID cut at MAX_HEADER_FIELD characters, so a stored one that long matches a live one
// that starts with it. Angle brackets and outer whitespace are ignored; an empty ID matches
// nothing.
function carriesMessageId(liveId, storedId) {
  const live = bareMessageId(liveId);
  const stored = bareMessageId(storedId);
  if (!live || !stored) return false;
  return live === stored || (String(storedId).length >= MAX_HEADER_FIELD - 1 && live.startsWith(stored));
}

const timeOf = d => (d == null ? NaN : new Date(d).getTime());

// A server copy's first From address, as parseMessage derives a row's from_email from it.
function senderOf(copy) {
  const from = copy.envelope.from?.[0] || {};
  return sanitizeStr(from.address || (from.mailbox && from.host ? `${from.mailbox}@${from.host}` : ''));
}

// Whether a server copy, FETCHed with its envelope and INTERNALDATE, is the message a row of the
// messages table describes, before a permanent delete. If either has a Message-ID ('<>' and
// blanks are none), both must carry the same one. If neither does, the copy's INTERNALDATE must
// be the row's date, which sync stores from it, its sender the row's from_email, in any case, and
// its subject the row's, derived as resolveSubject does, when its envelope has one: without one,
// sync took the row's from the Subject header, which is not fetched here. A row matched that way
// can still be another message's twin (see hasOtherMatch).
//
// A Message-ID is not unique. A message filed twice in a folder, or two messages that share an
// ID, can be taken for each other, so a row whose uid now holds the other copy deletes that one.
// That is an accepted limit of identifying mail by Message-ID.
export function isRowsMessage(row, copy) {
  if (!row || !copy?.envelope) return false;
  const liveId = copy.envelope.messageId;
  if (bareMessageId(row.message_id) || bareMessageId(liveId)) return carriesMessageId(liveId, row.message_id);
  if (timeOf(row.date) !== timeOf(copy.internalDate)) return false; // NaN, for a missing one, equals nothing
  if (senderOf(copy).toLowerCase() !== String(row.from_email ?? '').toLowerCase()) return false;
  const subject = copy.envelope.subject ? sanitizeStr(decodeMimeWords(copy.envelope.subject).trim()) : '';
  return !subject || subject === row.subject;
}

const DAY_MS = 24 * 60 * 60 * 1000;

// Whether a message in the selected mailbox other than the one at `uid` also matches a row with
// no Message-ID (see isRowsMessage). Without a stored size, nothing such a row holds tells the two
// apart, so it could be either and must not be deleted. Every match has the row's date as its
// INTERNALDATE, so only the days around it are searched, wide enough for any server's time zone;
// a search that fails counts as a match. `searched` keeps each day's copies for the next row.
async function hasOtherMatch(client, row, uid, searched = new Map()) {
  const day = Math.floor(timeOf(row.date) / DAY_MS);
  if (!searched.has(day)) {
    const found = await client.search({ since: new Date((day - 2) * DAY_MS), before: new Date((day + 3) * DAY_MS) }, { uid: true });
    if (!Array.isArray(found)) return true;
    const copies = [];
    if (found.length) {
      for await (const msg of client.fetch(found.join(','), { uid: true, envelope: true, internalDate: true }, { uid: true })) copies.push(msg);
    }
    searched.set(day, copies);
  }
  return searched.get(day).some(copy => copy.uid !== Number(uid) && isRowsMessage(row, copy));
}

// What a moved message is known by in its new folder. Everything here is part of the message
// itself, which MOVE and COPY carry over unchanged: the envelope's Message-ID, sender, subject and
// Date header, and the size. A server may give the new copy its own INTERNALDATE, so that is left
// out. Two copies of one message share all of it.
function contentKey(copy) {
  const e = copy.envelope;
  return JSON.stringify([bareMessageId(e.messageId), senderOf(copy).toLowerCase(), e.subject ?? '', timeOf(e.date) || null, copy.size ?? null]);
}

// Pairs each moved message, as a FETCH of the source found it before the move, with its copy among
// the destination's arrivals, by content (contentKey), and returns source uid -> destination uid.
// Whatever else reached the folder meanwhile (new mail, another client's move, another move of
// ours) is among the arrivals too, so nothing is paired by count or order. A message that shares
// its content with another moved message or another arrival is left out, since either could be it.
export function pairMovedCopies(moved, arrivals) {
  const byKey = (copies) => {
    const groups = new Map();
    for (const c of copies) {
      if (!c?.envelope) continue;
      const k = contentKey(c);
      groups.set(k, [...(groups.get(k) || []), c]);
    }
    return groups;
  };
  const landed = byKey(arrivals);
  const uidMap = new Map();
  for (const [k, sources] of byKey(moved)) {
    const found = landed.get(k);
    if (sources.length === 1 && found?.length === 1) uidMap.set(Number(sources[0].uid), Number(found[0].uid));
  }
  return uidMap;
}

const COPY_IDENTITY = { uid: true, envelope: true, size: true };

// The server copies at `range` in the selected mailbox, by uid, or null when the FETCH fails. An
// unsolicited FETCH (a flag change) carries no envelope and is not one.
async function fetchCopies(client, range) {
  try {
    const copies = new Map();
    for await (const msg of client.fetch(range, COPY_IDENTITY, { uid: true })) {
      if (msg.envelope) copies.set(msg.uid, msg);
    }
    return copies;
  } catch (err) {
    console.warn(`FETCH of ${client.mailbox?.path} UID(s) ${range} for a move failed: ${err.message}`);
    return null;
  }
}

// `toFolder`'s UIDNEXT, read while another mailbox is selected, or null when STATUS fails.
async function uidNextOf(client, toFolder) {
  try {
    return (await client.status(toFolder, { uidNext: true }))?.uidNext ?? null;
  } catch (err) {
    console.warn(`STATUS ${toFolder} before a move failed: ${err.message}`);
    return null;
  }
}

// The messages that reached `toFolder` from `uidNext` on, FETCHed. Selects toFolder, and throws
// when it cannot be searched or FETCHed. The filter guards the RFC 3501 `n:*`
// quirk: when nothing arrived, the server still returns the folder's newest message.
async function fetchArrivals(client, toFolder, uidNext) {
  const lock = await client.getMailboxLock(toFolder);
  try {
    const found = await client.search({ uid: `${uidNext}:*` }, { uid: true });
    if (!Array.isArray(found)) throw new Error(`destination UID SEARCH returned ${found}`);
    const arrived = found.filter(u => u >= uidNext);
    if (!arrived.length) return new Map();
    const copies = await fetchCopies(client, arrived.join(','));
    if (!copies) throw new Error(`FETCH of the arrivals in ${toFolder} failed`);
    return copies;
  } finally {
    lock.release();
  }
}

// Moves one UID from `fromFolder` to `toFolder` and returns its uid there, or null when that is
// not known. Without UIDPLUS the server names no new uid, and the source uid is no stand-in for
// it: in the destination it can belong to another message, which every later action on the row
// would then reach (#665). So the message is FETCHed before the move and found among the
// destination's arrivals afterwards, on the same session (pairMovedCopies).
async function moveOneUid(client, uid, fromFolder, toFolder) {
  const follow = !client.capabilities?.has('UIDPLUS');
  let result;
  let uidNext = null;
  let before = null;
  const lock = await client.getMailboxLock(fromFolder);
  try {
    if (follow) {
      uidNext = await uidNextOf(client, toFolder);
      if (uidNext != null) before = await fetchCopies(client, String(uid));
    }
    result = await moveUids(client, String(uid), toFolder);
  } finally {
    lock.release();
  }
  if (result === false) throw new Error('messageMove returned false: the server did not confirm the move');
  if (result?.uidMap) return result.uidMap.get(Number(uid)) || null;
  const moved = before?.get(Number(uid));
  if (!moved) return null;
  try {
    const arrivals = await fetchArrivals(client, toFolder, uidNext);
    return pairMovedCopies([moved], [...arrivals.values()]).get(Number(uid)) || null;
  } catch (err) {
    // The move went through, so this does not throw; but the session may be the reason it
    // failed (a stall, a dropped socket), so close it rather than hand it back to the pool.
    console.warn(`Moved UID ${uid} to ${toFolder}, but its new UID could not be found: ${err.message}`);
    try { client.close(); } catch { /* already closed */ }
    return null;
  }
}

// The UIDs a UID set such as "4,7:9" names, or null for one this cannot list exactly (a `*`, a
// malformed part, or a range too wide to be a set MailFlow built).
export function uidSetMembers(set) {
  const out = [];
  for (const part of String(set).split(',')) {
    const m = /^(\d+)(?::(\d+))?$/.exec(part.trim());
    if (!m) return null;
    const a = Number(m[1]);
    const b = m[2] === undefined ? a : Number(m[2]);
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    if (hi - lo > 10_000 || out.length > 10_000) return null;
    for (let uid = lo; uid <= hi; uid++) out.push(uid);
  }
  return out;
}

// client.messageMove without its data loss. On a server without MOVE (RFC 6851) imapflow
// emulates it as COPY, then \Deleted + EXPUNGE, and expunges even when the COPY failed: its
// COPY resolves false on a NO rather than throwing, so a full quota or a missing destination
// destroyed the message (postalsys/imapflow#406). Emulate it here and delete only once the
// server has confirmed the copy.
// Permanently remove exactly the UIDs in `range` from the selected mailbox. Returns false,
// having expunged nothing of anyone else's, when that cannot be done safely.
//
// imapflow's messageDelete flags the UIDs \Deleted without checking that the STORE worked, then
// sends UID EXPUNGE with UIDPLUS or a plain EXPUNGE without it. A plain EXPUNGE removes every
// message in the mailbox flagged \Deleted, including ones another client flagged and left for
// the user to undelete (Thunderbird's "mark as deleted", older Outlook). So without UIDPLUS the
// other flagged messages are unflagged for the duration and reflagged afterwards, and nothing is
// expunged if they cannot be unflagged. A refused \Deleted STORE on our own UIDs stops here too,
// instead of being reported as a delete that did not happen.
//
// A server whose UID EXPUNGE cannot be trusted (client.mfUntrustedUidExpunge, see
// untrustedUidExpunge) gets the same protection as one without UIDPLUS, and two more checks. QQ
// Mail answered `UID EXPUNGE 8362:8367` by removing 8362 and UID 2, an old message outside the
// set, and left 8363-8367 behind still flagged (#911): as if it ran a plain EXPUNGE over a view
// of the mailbox that did not yet hold mail delivered in the last minute or so. So every UID must
// be visible to a UID SEARCH before anything is flagged, and the delete only counts as done when a
// SEARCH afterwards no longer finds any of them.
export async function expungeUids(client, range) {
  const set = [].concat(range).join(',');
  const untrusted = client.mfUntrustedUidExpunge === true;
  let others = [];
  if (untrusted || !client.capabilities?.has('UIDPLUS')) {
    const ours = await client.search({ uid: set }, { uid: true });
    const flagged = await client.search({ deleted: true }, { uid: true });
    // A non-array result means the SEARCH failed; carrying on would read as "nothing else is
    // flagged" and the EXPUNGE would destroy them.
    if (!Array.isArray(ours) || !Array.isArray(flagged)) return false;
    const mine = new Set(ours.map(Number));
    if (untrusted) {
      const wanted = uidSetMembers(set);
      if (!wanted || wanted.some(uid => !mine.has(uid))) {
        console.warn(`Not expunging UID(s) ${set} in ${client.mailbox?.path}: the server does not list all of them yet`);
        return false;
      }
    }
    others = flagged.filter(uid => !mine.has(Number(uid)));
    if (others.length && (await client.messageFlagsRemove(others.join(','), ['\\Deleted'], { uid: true })) === false) {
      return false;
    }
  }
  try {
    if ((await client.messageFlagsAdd(set, ['\\Deleted'], { uid: true })) === false) return false;
    const existsBefore = client.mailbox?.exists;
    if ((await client.messageDelete(set, { uid: true })) === false) return false;
    if (!untrusted) return true;
    // Nothing can bring back a message the server removed outside the set, but it must not go
    // unnoticed: imapflow lowers `exists` for every EXPUNGE response.
    const removed = typeof existsBefore === 'number' && typeof client.mailbox?.exists === 'number'
      ? existsBefore - client.mailbox.exists : null;
    const asked = uidSetMembers(set)?.length;
    if (removed != null && asked != null && removed > asked) {
      console.error(`Expunge of UID(s) ${set} in ${client.mailbox?.path} removed ${removed} message(s), ${removed - asked} more than asked: the server removed mail outside the set`);
    }
    const left = await client.search({ uid: set }, { uid: true });
    if (!Array.isArray(left)) return false;
    if (left.length) {
      console.warn(`Expunge of UID(s) ${set} in ${client.mailbox?.path} left ${left.join(',')} in place`);
      return false;
    }
    return true;
  } finally {
    if (others.length) {
      const restored = await client.messageFlagsAdd(others.join(','), ['\\Deleted'], { uid: true }).catch(() => false);
      if (restored === false) {
        console.warn(`Could not re-flag UID(s) ${others.join(',')} in ${client.mailbox?.path} as \\Deleted after an expunge: they are no longer marked for deletion`);
      }
    }
  }
}

async function moveUids(client, range, toFolder) {
  // imapflow's own test for MOVE (hasCapability in lib/tools.js), where IMAP4rev2 includes
  // it. This must never say yes where imapflow says no, or its unchecked fallback runs.
  const caps = client.capabilities;
  const hasMove = caps?.has('MOVE') || client.enabled?.has('IMAP4REV2')
    || (caps?.has('IMAP4rev2') && !caps?.has('IMAP4rev1'));
  if (hasMove) return client.messageMove(range, toFolder, { uid: true });

  const copied = await client.messageCopy(range, toFolder, { uid: true });
  if (!copied) return false;
  // The copy has landed, so a failed delete leaves the message in both folders rather than
  // losing it. imapflow's fallback reports that as moved too; callers that retry a failed
  // move (snooze wake-up) would otherwise add another copy on every attempt.
  if (!(await expungeUids(client, range))) {
    console.warn(`Emulated move ${client.mailbox?.path} → ${toFolder} of UID(s) ${range}: copied, but the source could not be deleted — the message is now in both folders`);
  }
  return copied;
}

// Tells the user's tabs that a Drafts folder changed, so the Inbox re-checks its reply-draft
// markers. `folder` counts as Drafts by the same rule the marker lookup uses (routes/draft.js):
// the mapped Drafts folder or one flagged \Drafts. Best-effort: a failure here must not fail the
// sync that called it, and only delays a marker until the next refresh.
export async function noteDraftsChanged(mgr, account, folder) {
  try {
    const folders = (await query(
      'SELECT account_id, path, special_use, no_select FROM folders WHERE account_id = $1 AND path = $2',
      [account.id, folder]
    )).rows;
    if (draftFolderPaths(account.id, account.folder_mappings, folders).includes(folder)) {
      mgr.broadcast({ type: 'drafts_changed', accountId: account.id }, account.user_id);
    }
  } catch (err) {
    console.warn(`Drafts change notice failed for ${logAccount(account)}/${folder}:`, err.message);
  }
}

export class ImapManager {
  constructor(wss) {
    this.wss = wss;
    // Snoozes being woken right now, by the sweep or by hand, so neither moves one twice.
    this._wakingSnoozes = new Set();
    this._statusSyncRunning = new Set();
    this._statusSyncBackoff = new Map();
    this._statusAccountTimers = new Map();
    this.folderStatusMonitor = new FolderStatusMonitor({
      withClient: (account, fn) => this._withCountClient(account, fn),
      enqueueSync: (account, path, status) => this._queueObservedFolder(account, path, status),
      broadcast: (event, userId) => this.broadcast(event, userId),
    });
    this._folderStatusTimer = setInterval(() => {
      query("SELECT * FROM email_accounts WHERE enabled AND protocol='imap'")
        .then(({ rows }) => { for (const account of rows) this.folderStatusMonitor.refresh(account).catch(() => {}); })
        .catch(err => console.warn('Folder status scheduler:', err.message));
    }, 10000);
    this.connections = new Map();   // accountId -> ImapFlow (persistent sync connection)
    this.statusWatchers = new Map(); // accountId -> { client, timer, busy, stopped, lastMessages } (STATUS-polled providers)
    this.syncIntervals = new Map();
    this.pluginSyncIntervals = new Map(); // `${accountId}::${pluginId}` -> timer for a plugin's periodic sync tick
    this.backfillRunning = new Set(); // `${accountId}:${folder}` — prevent duplicate folder backfills
    this.backfillAllRunning = new Set(); // accountId — prevent concurrent full backfill sequences
    this._bgConnSem = createKeyedSemaphore(BACKGROUND_CONN_MAX_PER_HOST); // cap concurrent background IMAP conns (backfill + snippet indexer) per provider host
    // Serializes antispam auto-moves per account (keyed by account id) — see
    // AUTO_MOVE_MAX_CONCURRENT_PER_ACCOUNT. Classification stays concurrent.
    this._autoMoveSem = createKeyedSemaphore(AUTO_MOVE_MAX_CONCURRENT_PER_ACCOUNT);
    this._replyDraftSem = createKeyedSemaphore(1);
    this._replyDraftQueries = new Map();
    this._connectCooldown = new Map(); // accountId -> { until: ms, failures: number } after connection refusals
    this._flagOpChains = new Map(); // accountId -> tail promise; serializes setFlag per account (#474 round 4 review)
    // Refusals seen on SECONDARY connections (the folder-status counter, background body
    // prefetch) are tracked apart from _connectCooldown, which live sync owns.
    //
    // Both were one counter, and a provider that accepts the sync connection while refusing
    // additional concurrent logins could never escalate past the base delay: the folder
    // status connect was refused and armed 30s, then the next successful sync tick cleared
    // the counter as "healthy again", so the next refusal was once more refusal #1. #474
    // shows the loop verbatim, reconnect, refusal #1, 30s, repeat, never reaching a delay
    // long enough for the provider to recover. A successful sync is not evidence that
    // secondary connections are welcome, so it no longer speaks for them.
    this._secondaryCooldown = new Map(); // accountId -> { until: ms, failures: number }
    // Hand the module-level pool grow this manager's secondary backoff (#474 round 5): a
    // grow is a fresh AUTHENTICATE, so it must honor and arm the same ladder every other
    // secondary login does. Registration (not imports) because the ladder is instance
    // state; the last-constructed manager wins, which is the production singleton.
    registerPoolSecondaryGate({
      isBlocked: (accountId) => this._secondaryConnectBlocked(accountId),
      noteRefusal: (account) => this._noteSecondaryRefusal(account),
      clearCooldown: (account) => this._clearSecondaryCooldown(account.id),
    });
    // accountId -> the value last persisted to email_accounts.sync_error: a string (error is
    // showing), null (known clear), or absent (unknown — e.g. just after a restart, where the
    // DB may still hold a stale error, so the next call writes through unconditionally).
    // Lets the success paths skip a redundant UPDATE on every sync tick.
    this._syncErrorState = new Map();
    this._accountErrorStreak = new Map(); // accountId -> consecutive recoverable failures not yet surfaced
    this._errorForgets = new Map(); // accountId -> times forgetAccountError ran (see there)
    this.onDemandSyncing = new Map(); // awaitable folder sync claims
    // Bounded engine facade handed to plugin hooks instead of `this` — plugins get only the reviewed
    // sync/label primitives (see mailEngineFacade), never the raw engine, its connections, or locks.
    this.pluginFacade = createPluginMailFacade(this);
    this.syncingAccounts = new Set(); // prevent overlapping interval syncs
    this.syncStartedAt = new Map();   // accountId -> ms when the current sync tick began (hung-sync detection)
    this.syncThrottleSkips = new Map(); // accountId -> remaining ticks to skip when throttled
    this.connectingAccounts = new Set(); // prevent concurrent connectAccount calls for same account
    this.userSyncIntervalMs = new Map(); // userId -> interval ms (user-configurable)
    this.userFolderSyncIntervalMs = new Map(); // userId -> folder-structure sync ms (0 = never)
    this.lastFolderSyncAt = new Map(); // accountId -> last folder-structure sync timestamp
    this._pollOnlyAccounts = new Set(); // accountId — demoted to poll-only (no persistent IDLE) by the per-host connection budget (#379)
    this._idleMissStreak = new Map(); // accountId -> consecutive health checks seen NOT idling despite IDLE being enabled
    this.snippetIndexerRunning = new Set(); // accountId — prevent duplicate snippet-index runs
    this.snippetStructureFirst = new Set(); // accountId: the server refuses guessed body parts (Proton Mail Bridge, #768)
    this.snippetBackoff = new Map();        // imap_host -> { failures, until } circuit breaker (host-level: a per-host connection limit hits every account on that host, so back them all off together)
    this.lastUserActivity = new Map();      // accountId -> ms timestamp of last live body fetch
    this.syncTickCount = new Map(); // accountId -> successful sync ticks (for reconcile scheduling)
    this.lastSyncOkAt = new Map(); // accountId -> ms timestamp of last successful sync tick (staleness detection)
    this._flagDebounceTimers   = new Map(); // accountId -> debounce timer for flag-change syncs
    this._expungeDebounceTimers = new Map(); // accountId -> debounce timer for expunge reconciles
    this._pendingFlagSync = new Set(); // accountId — flag sync was skipped because a full sync was running; drain after sync
    this._pendingNewMail = new Set(); // accountId — new mail (EXISTS) arrived while a sync was running; sync again after it
    // accountId -> how many times it was disconnected; a connect in flight stops when it changes.
    this._disconnectGeneration = new Map();
    // `${accountId}\n${folder}` -> how many mark-all-reads of it are still writing to the server.
    this._markingAllRead = new Map();
    // Pauses before each retry of a mark-all-read whose \Seen write failed (tests shorten them).
    this._markAllReadRetryMs = [5000, 30000];
    // accountId -> Map<`${messageId}:${flag}`, { messageId, flag, attempts }>: local read/star
    // changes whose IMAP push failed and must be retried until the server confirms them.
    this._pendingFlagPush = new Map();
    // Tracks UIDs that are actively being moved by inboxRules so reconcileDeletes
    // does not delete the DB row if an EXPUNGE arrives before the DB update completes,
    // or if the server is non-UIDPLUS and the DB temporarily holds a stale UID.
    // Keys are "${accountId}:${folder}:${uid}" strings.
    this._pendingMoveUids = new Map(); // "acct:folder:uid" -> active guard count (ref-counted)
    this._stalenessCheckRunning = false; // re-entrancy guard for the staleness-probe cycle

    // Health check: every 90 seconds, find any enabled IMAP accounts that have no
    // active connection and no in-progress connect attempt, and reconnect them.
    // This recovers accounts that fail the startup connection silently (e.g. a slow
    // IMAP server that times out on the first attempt) without waiting for a manual sync.
    this._healthCheckTimer = setInterval(async () => {
      try {
        const result = await query(
          // imap_host/oauth_provider are needed for providerProfile() in the IDLE-invariant
          // check below; they are not credentials, so this stays a cheap non-secret query.
          "SELECT id, email_address, imap_host, oauth_provider FROM email_accounts WHERE enabled = true AND protocol = 'imap'"
        );
        for (const row of result.rows) {
          // A poll-only account (per-host budget) holds no persistent connection by design; while
          // its poll timer is live it is healthy, so don't treat it as "not connected" and try to
          // reconnect it into an always-on connection. If its timer somehow died it falls through
          // and reconnects — which re-establishes poll-only via connectAccount.
          const pollOnlyHealthy = this._pollOnlyAccounts.has(row.id) && this.syncIntervals.has(row.id);
          if (!this.connections.has(row.id) && !this.connectingAccounts.has(row.id) && !pollOnlyHealthy) {
            // Respect the connection-refusal cooldown — connectAccount would bail anyway, so
            // skip early to avoid a needless credential fetch and a misleading log line.
            const cd = this._connectCooldown.get(row.id);
            if (cd && Date.now() < cd.until) continue;
            // Only fetch full credentials when a reconnect is actually needed
            const full = await query('SELECT * FROM email_accounts WHERE id = $1', [row.id]);
            const account = full.rows[0];
            if (!account) continue;
            console.log(`Health check: reconnecting ${logAccount(account)} (not connected)`);
            this.connectAccount(account).catch(err =>
              console.error(`Health check reconnect failed for ${logAccount(account)}:`, err.message)
            );
          } else if (this.connections.has(row.id)) {
            // Observability: a connected account whose sync ticks have silently stalled
            // (stale/half-open connection) passes the presence check above and is never
            // reconnected. Warn so the condition is diagnosable from logs. Auto-recovery
            // is intentionally NOT done here yet — confirm the mechanism first.
            const last = this.lastSyncOkAt.get(row.id);
            if (last && Date.now() - last > STALE_SYNC_WARN_MS) {
              const mins = Math.round((Date.now() - last) / 60000);
              console.warn(`Health check: ${logAccount(row)} connected but no successful sync in ${mins}m — possible stale connection`);
            }
            // Assert the IDLE invariant. An account configured for push that is never observed
            // idling is silently degraded to polling: mail still arrives, so nothing else in the
            // system notices, and the only visible symptom is provider-specific (Zoho drops a
            // non-IDLE session after ~295s). This exact state ran unnoticed on every account
            // until it was found by reading raw IMAP traffic; the check below makes it say so.
            // Poll-only accounts hold no IDLE connection by design and are exempt.
            const client = this.connections.get(row.id);
            if (client && !this._pollOnlyAccounts.has(row.id) && providerProfile(row).usesIdle !== false) {
              if (client.idling) {
                this._idleMissStreak.delete(row.id);
              } else {
                const misses = (this._idleMissStreak.get(row.id) || 0) + 1;
                this._idleMissStreak.set(row.id, misses);
                // Warn once on crossing the threshold, not every cycle: the condition persists
                // until reconnect, and a per-cycle warning would drown the log it belongs in.
                if (misses === IDLE_MISS_WARN_STREAK) {
                  console.warn(`Health check: ${logAccount(row)} has IDLE enabled but has not been idling for ${misses} consecutive checks — push is inactive, this account is polling only`);
                }
              }
            }
          }
        }
      } catch (err) {
        console.error('Health check error:', err.message);
      }
    }, 90000); // 90 seconds — fast enough to catch startup failures, slow enough not to spam

    // Snippet-backfill scheduler: periodically resume snippet indexing for connected
    // accounts that still have a backlog, so a large account (>10k missing snippets)
    // keeps draining without waiting for a reconnect/restart. startSnippetIndexer caps
    // each run and self-guards against concurrent runs, so this is a safe nudge.
    this._snippetSchedulerTimer = setInterval(async () => {
      try {
        for (const accountId of this.connections.keys()) {
          if (this.snippetIndexerRunning.has(accountId)) continue;
          const backlog = await query(
            "SELECT 1 FROM messages WHERE account_id = $1 AND (snippet IS NULL OR snippet = '') AND snippet_attempted_at IS NULL LIMIT 1",
            [accountId]
          );
          if (!backlog.rows.length) continue;
          const acct = await query('SELECT * FROM email_accounts WHERE id = $1', [accountId]);
          if (!acct.rows.length) continue;
          // Host-level circuit breaker: skip if this account's provider host is backing off
          // (another account on it was just refused). startSnippetIndexer re-checks; this only
          // avoids the run setup. Keyed by imap_host, so it needs the fetched account row.
          const bo = this.snippetBackoff.get((acct.rows[0].imap_host || '').toLowerCase());
          if (bo && Date.now() < bo.until) continue;
          this.startSnippetIndexer(acct.rows[0]).catch(err =>
            console.warn(`Scheduled snippet indexer failed for account ${accountId}:`, err.message)
          );
        }
      } catch (err) {
        console.error('Snippet scheduler error:', err.message);
      }
    }, 10 * 60 * 1000); // every 10 minutes

    // Active staleness check. A long-lived IDLE connection can go "deaf": commands keep
    // succeeding but the server stops reflecting new mail on it, so sync ticks complete
    // without seeing arrivals (observed as ~8–60 min delays on an otherwise-healthy
    // account). IDLE re-entry does NOT clear it — and, critically, neither does a reused
    // POOL connection: with some servers (e.g. PurelyMail) every existing session shares
    // the same frozen mailbox view, so only a BRAND-NEW LOGIN reliably sees the missed
    // mail. So each cycle we open a genuinely fresh ImapFlow connection per account (the
    // key fix over the earlier pooled probe, which shared the frozen view and could not
    // see the missed mail), ask the server via UID SEARCH whether it holds any UID ABOVE
    // our highest synced UID, and if so evict the persistent connection (which also
    // unhangs a stuck sync on it) plus the body-fetch pool, then reconnect. The probe is
    // an independent login, so it runs even while a sync is in flight — including a HUNG
    // half-open sync, which is the very case that needs recovery. To avoid churning a
    // genuinely HEALTHY in-flight sync (one about to commit the mail it is fetching), the
    // eviction defers only when a sync started within the last SYNC_HUNG_MS. It is a
    // UID-watermark test (not a message-count comparison) so old never-synced messages
    // (a backfill gap) don't cause endless reconnect-churn.
    //
    // One provider-shaped exception to "fresh login every cycle" (#474 round 5): a
    // secondaryOverPool provider (Yahoo) probes over the shared body pool instead of a
    // fresh login, and skips the cycle while the secondary backoff is armed with no
    // pooled session to reuse. Against a provider that rate-limits AUTHENTICATE itself,
    // the fresh probe was the biggest leak: a refused login every 3 minutes, 15/hr in the
    // reporter's count, and it never armed any ladder. The frozen-view caveat above is
    // PurelyMail's, and PurelyMail keeps the fresh path; the pooled session is still
    // independent of the persistent connection, so the question the probe asks — does the
    // server hold mail the sync missed — keeps its meaning. The accepted trade: a
    // provider whose POOLED session also froze would go undetected, which Yahoo has never
    // shown, against 20 doomed logins/hr, which it has. Every other provider keeps the
    // round-4 behavior exactly (fresh login every cycle, ladder untouched), so no
    // unrelated background refusal can ever suppress deaf-IDLE recovery there.
    this._stalenessCheckTimer = setInterval(async () => {
      // Re-entrancy guard: the per-account probes below do blocking network I/O
      // sequentially, so a slow cycle (many accounts, or one on a degraded provider)
      // can outlast STALENESS_CHECK_MS. Without this, setInterval would launch a second
      // concurrent cycle, multiplying simultaneous fresh logins per account and pushing
      // connection-limited providers (e.g. iCloud) over their session limit.
      if (this._stalenessCheckRunning) return;
      this._stalenessCheckRunning = true;
      try {
        for (const accountId of [...this.connections.keys()]) {
          // Skip ONLY when a reconnect is already in flight — that path owns recovery.
          // We deliberately do NOT skip accounts that are mid-sync: the probe below is a
          // genuinely independent fresh login, so it runs safely alongside a sync — and a
          // HUNG sync (half-open connection, pinning the sync lock for the full 55s) is
          // exactly when the persistent connection is deaf and we most need to act. The
          // earlier "skip busy accounts" guard disabled recovery during precisely that
          // window, leaving only the slow timeout-then-reconnect self-heal.
          if (this.connectingAccounts.has(accountId)) continue;

          // Capture the exact connection object we are judging. If it is replaced (a
          // reconnect completes) between here and the eviction decision below, we must
          // NOT evict its healthy successor.
          const observed = this.connections.get(accountId);
          if (!observed) continue;

          try {
            const acct = await query('SELECT * FROM email_accounts WHERE id = $1', [accountId]);
            const account = acct.rows[0];
            if (!account) continue;
            // Our highest synced INBOX UID — the watermark for "have we seen the newest mail".
            const { rows: [w] } = await query(
              "SELECT MAX(uid)::bigint AS maxuid FROM messages WHERE account_id = $1 AND folder = 'INBOX'",
              [accountId]
            );
            const maxUid = w.maxuid ? Number(w.maxuid) : 0;
            if (!maxUid) continue; // nothing synced yet — backfill owns initial population

            // Shared probe body: SELECT INBOX, ask for UIDs above the watermark, confirm
            // them with FETCH. Works over a fresh login or a pooled session alike.
            const probeInbox = async (probeClient) => {
              const lock = await probeClient.getMailboxLock('INBOX');
              try {
                // Filter guards the IMAP `n:*` quirk: when n exceeds the highest UID
                // the server returns that highest UID, which is NOT above maxUid. Cap to
                // the newest 200 — enough to prove a miss without a huge FETCH on a deep gap.
                const above = await probeClient.search({ uid: `${maxUid + 1}:*` }, { uid: true });
                const candidates = (above || []).filter(u => u > maxUid).slice(-200);
                if (candidates.length === 0) return 0;
                // Some servers advertise phantom UIDs that cannot be fetched.
                // Confirm candidates with FETCH before diagnosing a missed message;
                // every returned UID needs its own cached INBOX copy on all providers.
                const fetched = [];
                for await (const m of probeClient.fetch(candidates.join(','), { uid: true, envelope: true }, { uid: true })) {
                  const raw = m.envelope?.messageId;
                  fetched.push({ uid: m.uid, messageId: raw ? raw.replace(/[<>]/g, '').trim() : null });
                }
                if (fetched.length === 0) return 0; // every candidate was a phantom
                return countMissingInboxCopies(account, fetched);
              } finally { lock.release(); }
            };

            const overPool = providerProfile(account).secondaryOverPool === true;

            let missed = 0;
            if (overPool) {
              // Skip the cycle while the secondary backoff is armed and no pooled session
              // exists to reuse: a probe could only trigger a grow the gate will refuse.
              // With an idle pooled client the probe still runs — reuse costs no login and
              // is the one thing a refusing provider keeps serving. Deliberately scoped to
              // secondaryOverPool providers (review of round 5): everywhere else the probe
              // keeps its round-4 behavior — a fresh login every cycle, ladder untouched —
              // because letting a ladder that unrelated background refusals can arm
              // suppress the deaf-IDLE check would trade recovery latency on EVERY
              // provider for a leak only session-limited providers have.
              if (this._secondaryConnectBlocked(accountId)
                && !hasIdlePooledClient(connectionPools, accountId)) continue;
              // Session-limited provider: probe over the shared body pool (one session on
              // Yahoo, serialized by the pool itself). A grow, if the pool is empty, goes
              // through acquirePooledClient's gate, which owns the ladder arming/clearing —
              // so this path deliberately never touches the ladder. Acquired OUTSIDE the
              // command deadline: acquire has its own bounded timeout, and racing it would
              // strand an abandoned waiter in the pool queue for the full acquire window.
              const pooledProbe = await acquirePooledClient(account);
              try {
                missed = await raceTimeout(probeInbox(pooledProbe), 25000, 'Staleness probe');
              } catch (err) {
                // A rejected or TIMED-OUT probe may leave a command in flight, and this is
                // the account's only shared session, so it must not go back to the pool
                // idle (review of round 5: a hung SEARCH held the one Yahoo session until
                // imapflow's 5-minute socketTimeout, and a click queued behind it could hit
                // poolExhausted on a healthy account). close() is the same invariant the
                // fresh path's finally enforces; the pool's close handler evicts it, and
                // release() below then just closes a client that is no longer pooled.
                try { pooledProbe.close(); } catch { /* already closed */ }
                throw err;
              } finally {
                releasePooledClient(account, pooledProbe);
              }
            } else {
              let probe = null;
              try {
                // Genuinely fresh login — NOT withFreshClient/pool, which can share the
                // frozen mailbox view. Token refresh and host/DNS resolution are bounded
                // (raceTimeout) so a hang in either can't wedge the sequential loop and, via
                // the re-entrancy guard, silently freeze the check for ALL accounts. The
                // probe socket is created only AFTER those succeed, so the finally below
                // always has a real client to close (no post-timeout connection can escape).
                const fresh = await raceTimeout(ensureFreshToken(account), 15000, 'Staleness token refresh');
                const { resolved, policy } = await raceTimeout(resolveAccountHost(fresh), 15000, 'Staleness host resolve');
                // Use the same admission control and IPv4 fallback as every other login.
                // Keep connection establishment outside the command deadline: otherwise
                // that deadline cancels the fallback before it can recover.
                probe = await connectImapClient(fresh, resolved, { policy }, 25000, 'Staleness connect');
                missed = await raceTimeout(probeInbox(probe), 25000, 'Staleness probe');
              } finally {
                // close() (not logout()) — destroys the socket AND aborts a still-pending
                // connect() left running by the race timeout, so a slow login can't leak an
                // authenticated session that lingers on a connection-limited server.
                if (probe) { try { probe.close(); } catch { /* already closed */ } }
              }
            }

            if (missed === 0) continue;

            // The server holds mail above our watermark. Decide whether it's safe to tear
            // down the persistent connection:
            //  - a reconnect started, or the connection was swapped out from under us while
            //    we probed → defer; the successor owns recovery.
            if (this.connectingAccounts.has(accountId)) continue;
            if (this.connections.get(accountId) !== observed) continue;
            //  - a sync that started only moments ago may be a HEALTHY tick fetching exactly
            //    this mail and about to commit — don't churn it. A sync running longer than
            //    SYNC_HUNG_MS has hung on a half-open connection (normal syncs finish in
            //    seconds), which is exactly what must be evicted.
            const wasSyncing = this.syncingAccounts.has(accountId);
            if (wasSyncing) {
              // Fail closed: only evict a syncing account when we can PROVE the sync is hung
              // (a recorded start time older than SYNC_HUNG_MS). If the start time is missing
              // (e.g. a code path that took the sync lock without recording one) or recent,
              // treat it as a healthy in-flight tick and defer.
              const startedAt = this.syncStartedAt.get(accountId);
              if (!startedAt || Date.now() - startedAt < SYNC_HUNG_MS) continue;
            }

            console.warn(`Staleness check: ${logAccount(account)} server has ${missed} INBOX message(s) above synced UID ${maxUid} — persistent connection ${wasSyncing ? 'hung mid-sync' : 'missed mail'}, forcing reconnect`);
            recordSyncSignal('staleness_missed_mail', { accountId, magnitude: missed });
            this.connections.delete(accountId);
            // close() (not logout()): logout() sends a LOGOUT command that itself hangs on a
            // half-open socket, so it would NOT promptly unhang a stuck sync. close() destroys
            // the socket immediately, forcing the hung sync command to reject at once so its
            // _syncTick reaches finally and releases the sync lock before the reconnect below.
            try { observed.close(); } catch { /* already closed */ }
            // The body-fetch pool shares the same frozen/half-open fate as the deaf
            // persistent connection (same account, same server session state), so drop it
            // too. Otherwise the next body fetch hangs on a stale pooled connection until
            // the hand-out NOOP (POOL_REFRESH_TIMEOUT_MS) or, with no mailbox selected,
            // POOL_STALL_TIMEOUT_MS closes it — the "preview hangs then eventually loads"
            // symptom after a late-notification reconnect.
            evictPool(accountId);

            // Reconnect + catch up. If a sync was hung, the close() above makes it error and
            // release the sync lock in ~a second; _syncTick would no-op while that lock is
            // still held, so give it a brief beat first. If nothing was syncing, reconnect now.
            const reconnect = () => this._syncTick(account).catch(err =>
              console.error(`Staleness reconnect sync failed for ${logAccount(account)}:`, extractImapError(err)));
            if (wasSyncing) setTimeout(reconnect, 3000);
            else reconnect();
          } catch (err) {
            recordWarning('staleness_error', accountId);
            // extractImapError, not err.message: this runs IMAP commands, so a rejection is
            // the generic 'Command failed' until the server's own text is pulled out. #474
            // reported this exact line as bare 'Command failed' after v3.5.3.
            console.warn(`Staleness check error for ${accountId}:`, extractImapError(err));
          }
        }
      } finally {
        this._stalenessCheckRunning = false;
      }
    }, STALENESS_CHECK_MS);

    // Durable flag-push reconciler: re-push any read/star change whose IMAP write failed,
    // until the server confirms it. Runs below the 30s local-wins window so its per-cycle
    // marker re-bump keeps a pull from reverting the change while the retry is outstanding.
    this._flagPushReconcilerTimer = setInterval(() => {
      if (this._flagPushRunning) return;
      this._flagPushRunning = true;
      this._reconcileFlagPushes()
        .catch(err => console.error('Flag-push reconciler error:', err.message))
        .finally(() => { this._flagPushRunning = false; });
    }, FLAG_PUSH_RECONCILE_MS);
  }

  // Record a local read/star change whose immediate IMAP push failed so the reconciler
  // re-pushes it until the server confirms. Keyed by message+flag; a repeat toggle updates
  // the intended `value` and preserves the attempt count. The reconciler pushes and
  // re-asserts THIS value — never a re-read of the row, which a concurrent flag-pull could
  // have reverted (that re-read was a silent-loss bug).
  _enqueueFlagPush(accountId, messageId, flag, value) {
    if (!accountId || !messageId) return;
    let ops = this._pendingFlagPush.get(accountId);
    if (!ops) { ops = new Map(); this._pendingFlagPush.set(accountId, ops); }
    const key = `${messageId}:${flag}`;
    const existing = ops.get(key);
    ops.set(key, { messageId, flag, value: !!value, attempts: existing ? existing.attempts : 0 });
  }

  // A later push of the SAME message+flag succeeded — drop any queued op so the reconciler
  // can't re-assert/re-push a now-stale value (e.g. mark-read failed, then mark-unread
  // succeeded: the queued read=true must not resurrect).
  _resolveFlagPush(accountId, messageId, flag) {
    const ops = this._pendingFlagPush.get(accountId);
    if (!ops) return;
    const key = `${messageId}:${flag}`;
    // Mark resolved as well as delete: a reconciler cycle may already hold this op object in
    // its snapshot, parked on an await — the flag lets it bail before clobbering the newer value.
    const op = ops.get(key);
    if (op) op.resolved = true;
    ops.delete(key);
    if (ops.size === 0) this._pendingFlagPush.delete(accountId);
  }

  // Re-bump the *_changed_at marker for every pending message up-front, before any
  // (possibly slow) setFlag, so the 30s "local wins" window can't lapse mid-cycle and let
  // a concurrent pull revert an unconfirmed change.
  async _rebumpFlagMarkers(ops) {
    const readIds = [];
    const starIds = [];
    for (const op of ops.values()) {
      (op.flag === '\\Seen' ? readIds : starIds).push(op.messageId);
    }
    if (readIds.length) {
      await query('UPDATE messages SET read_changed_at = NOW() WHERE id = ANY($1::uuid[])', [readIds]).catch(() => {});
    }
    if (starIds.length) {
      await query('UPDATE messages SET star_changed_at = NOW() WHERE id = ANY($1::uuid[])', [starIds]).catch(() => {});
    }
  }

  // Clear the marker for a message+flag once the server has confirmed (or we give up), so a
  // subsequent flag-sync pull resumes reflecting the server for that message.
  async _clearFlagMarker(messageId, flag) {
    const col = flag === '\\Seen' ? 'read_changed_at' : 'star_changed_at';
    // col is a fixed internal literal (not user input) — safe to interpolate.
    await query(`UPDATE messages SET ${col} = NULL WHERE id = $1`, [messageId]).catch(() => {});
  }

  async _reconcileFlagPushes() {
    for (const [accountId, ops] of this._pendingFlagPush) {
      if (ops.size === 0) { this._pendingFlagPush.delete(accountId); continue; }

      // Hold the local-wins window for all pending messages this cycle regardless of
      // whether we can push right now.
      await this._rebumpFlagMarkers(ops);

      // Only attempt pushes while the account has a live connection; otherwise keep the
      // ops queued (markers already re-bumped) and wait for reconnect. Not counted as an
      // attempt, so an outage doesn't burn the give-up budget.
      if (!this.connections.has(accountId)) continue;

      const acct = await query('SELECT * FROM email_accounts WHERE id = $1', [accountId]);
      const account = acct.rows[0];
      if (!account) { this._pendingFlagPush.delete(accountId); continue; }

      let processed = 0;
      for (const [key, op] of [...ops]) {
        if (processed >= FLAG_PUSH_PER_CYCLE) break; // rest wait for the next cycle
        if (!ops.has(key)) continue; // resolved by a concurrent successful push mid-cycle
        processed++;
        // Re-read only uid/folder (a move changes them) + existence — NOT the flag value,
        // which we own via op.value. A concurrent pull may have reverted the row, so
        // re-assert our intended value locally (with a fresh marker) before pushing the
        // same value, so a slow cycle can never let the change be silently lost.
        const { rows: [msg] } = await query(
          'SELECT uid, folder FROM messages WHERE id = $1',
          [op.messageId]
        );
        if (!msg) { ops.delete(key); continue; } // message gone — nothing to push
        // A concurrent successful push may have resolved this op during the await above —
        // don't re-assert/re-push a now-stale value over the newer one.
        if (op.resolved) continue;
        if (op.flag === '\\Seen') {
          await query('UPDATE messages SET is_read = $1, read_changed_at = NOW() WHERE id = $2', [op.value, op.messageId]).catch(() => {});
        } else {
          await query('UPDATE messages SET is_starred = $1, star_changed_at = NOW() WHERE id = $2', [op.value, op.messageId]).catch(() => {});
        }
        try {
          await this.setFlag(account, msg.uid, msg.folder, op.flag, op.value);
          // If a newer value was pushed elsewhere while our setFlag was in flight, leave its
          // marker in place and let the pull reconcile, rather than clearing to our stale push.
          if (!op.resolved) await this._clearFlagMarker(op.messageId, op.flag); // confirmed on server
          ops.delete(key);
        } catch (err) {
          op.attempts += 1;
          if (op.attempts >= FLAG_PUSH_MAX_ATTEMPTS) {
            console.warn(`Flag-push giving up after ${op.attempts} attempts (${op.flag} msg=${op.messageId}): ${extractImapError(err)}`);
            await this._clearFlagMarker(op.messageId, op.flag); // honest revert to server truth
            ops.delete(key);
          }
          // else keep queued; marker + value re-asserted above so nothing is lost before retry
        }
      }
      if (ops.size === 0) this._pendingFlagPush.delete(accountId);
    }
  }

  // New-mail detection for providers whose IDLE cannot be relied on.
  //
  // IDLE requires the server to send an untagged EXISTS on a session that has INBOX selected,
  // AND requires that session to be the one the server regards as the mailbox's push owner.
  // Neither holds everywhere:
  //
  //   * NetEase (126 / 163 / yeah) does not advertise IDLE at all — imapflow silently falls
  //     back to a NOOP loop — yet still reports client.idling === true, so the health check
  //     that is supposed to catch a deaf IDLE session cannot see it.
  //   * Tencent (QQ / Exmail) does advertise and accept IDLE, but hands the mailbox's push
  //     channel to whichever session selected INBOX last and never gives it back. Measured on
  //     a live account: an undisturbed session saw EXISTS 6.8s after delivery; the very same
  //     session then stayed silent for a whole 79s window once a second session had selected
  //     that INBOX; re-issuing SELECT on it did not restore delivery (80s silent). Every sync
  //     tick, backfill and staleness probe opens such a session, so IDLE here is deaf most of
  //     the time while still reporting healthy — which is exactly the "mail shows up half a
  //     minute late or only after a manual refresh" symptom.
  //
  // STATUS is the way out: it does not open a mailbox, so it cannot take the push channel
  // away, and it cannot be starved by whoever holds it. One extra login per account, kept
  // idle otherwise, is far cheaper than the polling-only fallback that once saturated a
  // per-IP limit (see the PROVIDERS.purelymail note), and it needs no fresh login per tick.
  // Measured on QQ at 3s spacing: new mail observed 7-8s after delivery, i.e. the same order
  // as a healthy IDLE push.
  //
  // Only `messages` is read on purpose. Tencent does not update uidNext in a STATUS response
  // (measured: constant across a delivery), so a count comparison is the only reliable trigger.
  _startStatusWatcher(account) {
    const intervalMs = providerProfile(account).statusWatchMs;
    if (!intervalMs) return;
    // A poll-only account already refreshes INBOX on every tick; a STATUS watch would only add
    // a second connection to the same provider.
    if (this._pollOnlyAccounts.has(account.id)) return;
    this._stopStatusWatcher(account.id);
    const state = { client: null, timer: null, busy: false, stopped: false, lastMessages: null };
    this.statusWatchers.set(account.id, state);

    const tick = async () => {
      // Never queue: a slow round trip must not build a backlog of overlapping polls.
      if (state.stopped || state.busy) return;
      state.busy = true;
      try {
        if (!state.client || !state.client.usable) {
          if (state.client) { try { state.client.close(); } catch { /* already closed */ } }
          state.client = null;
          state.lastMessages = null; // a fresh session has no baseline; re-read it silently
          const { resolved, policy } = await resolveAccountHost(account);
          const client = await connectImapClient(account, resolved,
            { enableIdle: false, policy }, 20000, 'STATUS watch');
          if (state.stopped) { try { client.close(); } catch { /* already closed */ } return; }
          state.client = client;
        }
        const status = await state.client.status('INBOX', { messages: true });
        const messages = Number(status?.messages);
        if (!Number.isSafeInteger(messages) || messages < 0) return;
        if (state.lastMessages !== null && messages > state.lastMessages) {
          console.log('STATUS watcher: new mail for ' + logAccount(account) + ' (' + state.lastMessages + ' -> ' + messages + ')');
          this.broadcast(
            { type: 'exists_hint', accountId: account.id, delta: messages - state.lastMessages },
            account.user_id
          );
          // Same hand-off as the EXISTS listener: a running sync owns the mailbox, so queue
          // rather than start a second one over it.
          if (this.syncingAccounts.has(account.id)) this._pendingNewMail.add(account.id);
          else setImmediate(() => { this._syncTick(account).catch(() => {}); });
        }
        state.lastMessages = messages;
      } catch (err) {
        // Idle sockets get reaped by the server; that is expected, not an outage. Drop the
        // client and let the next tick log in again. Debug-level: this runs every few seconds.
        if (state.client) { try { state.client.close(); } catch { /* already closed */ } }
        state.client = null;
        logger.debug(`STATUS watch for ${logAccount(account)}: ${extractImapError(err)}`);
      } finally {
        state.busy = false;
      }
    };
    console.log('STATUS watcher armed for ' + logAccount(account) + ', every ' + intervalMs + 'ms');
    state.timer = setInterval(tick, intervalMs);
    if (typeof state.timer.unref === 'function') state.timer.unref();
    tick();
  }

  _stopStatusWatcher(accountId) {
    const state = this.statusWatchers.get(accountId);
    if (!state) return;
    state.stopped = true;
    if (state.timer) clearInterval(state.timer);
    if (state.client) { try { state.client.close(); } catch { /* already closed */ } }
    this.statusWatchers.delete(accountId);
  }


  // Attach the three IDLE event listeners shared by both the initial connect path
  // and the in-_syncTick reconnect path. Centralised here so a fix in one place
  // automatically covers both code paths.
  _attachIdleListeners(client, account) {
    client.on('exists', ({ count, prevCount } = {}) => {
      if ((count ?? 0) <= (prevCount ?? 0)) return;
      // Push an optimistic delta to the frontend immediately so the unread badge
      // updates without waiting for the full IMAP fetch + DB insert cycle.
      // Guard on typeof prevCount: during initial mailbox select ImapFlow may
      // emit exists with prevCount=undefined, which would produce a wrong delta.
      if (typeof count === 'number' && typeof prevCount === 'number') {
        this.broadcast(
          { type: 'exists_hint', accountId: account.id, delta: count - prevCount },
          account.user_id
        );
      }
      if (this.syncingAccounts.has(account.id)) {
        // The running sync may already have read the mailbox, so this message could miss it and
        // wait for the next interval tick, a minute away. Two messages a moment apart, or new
        // mail while a fresh account's first syncs run, did exactly that. Sync again once it ends.
        this._pendingNewMail.add(account.id);
        return;
      }
      // Named for the IMAP response that fired it, NOT for IDLE. An untagged EXISTS arrives
      // during IDLE *or* as an unsolicited response to any polled command, so the old
      // "IMAP IDLE:" prefix asserted push was working on connections that were only polling —
      // which is precisely how a total absence of IDLE stayed invisible for months.
      console.log(`IMAP EXISTS: new mail for ${logAccount(account)} (${prevCount} → ${count})`);
      this._syncTick(account).catch(err =>
        console.warn(`IDLE-triggered sync error for ${logAccount(account)}:`, err.message)
      );
    });
    // Flag changes (e.g. read/unread from another client) arrive as unsolicited
    // FETCH responses during IDLE. Debounce to coalesce rapid bulk changes
    // (e.g. "mark all read") into a single lightweight flags-only fetch.
    client.on('flags', () => {
      const existing = this._flagDebounceTimers.get(account.id);
      if (existing) clearTimeout(existing);
      this._flagDebounceTimers.set(account.id, setTimeout(() => {
        this._flagDebounceTimers.delete(account.id);
        // As above: an unsolicited FETCH is not proof of IDLE. Name the response, not the mode.
        console.log(`IMAP FETCH: flag change for ${logAccount(account)}, syncing flags`);
        this._syncFlagsForRange(account).catch(err =>
          console.warn(`Flag-triggered sync error for ${logAccount(account)}:`, err.message)
        );
      }, 500));
    });
    // Expunge events fire when a message is permanently deleted or moved on
    // another client. Debounce bulk operations (e.g. emptying trash sends many
    // EXPUNGE responses in rapid succession) then reconcile to remove the
    // deleted messages from the local DB.
    client.on('expunge', () => {
      const existing = this._expungeDebounceTimers.get(account.id);
      if (existing) clearTimeout(existing);
      this._expungeDebounceTimers.set(account.id, setTimeout(() => {
        this._expungeDebounceTimers.delete(account.id);
        console.log(`IMAP IDLE: expunge for ${logAccount(account)}, reconciling`);
        this.reconcileDeletes(account).catch(err =>
          console.warn(`Expunge-triggered reconcile error for ${logAccount(account)}:`, err.message)
        );
      }, 1500));
    });
  }

  async connectAccount(account) {
    // Back off if this account is in a connection-refusal cooldown. Retrying a provider that
    // is rejecting connections (per-IP/per-account limit, temporary lock) every health-check
    // tick is exactly what escalates to IP bans / account locks. The cooldown's window is
    // honored here; the failure COUNT survives a successful login and is cleared by the
    // first successful SYNC (initial, tick, or poll-only), so a transient refusal recovers
    // on its own without a login-time reset the #474 provider exploited.
    const cd = this._connectCooldown.get(account.id);
    if (cd && Date.now() < cd.until) {
      logger.debug(`connectAccount: ${logAccount(account)} cooling down ${Math.round((cd.until - Date.now()) / 1000)}s after ${cd.failures} refusal(s)`);
      return false;
    }

    // Guard against concurrent connect calls for the same account.
    // This happens when startup and a WebSocket connection both call connectAllForUser
    // before the first connectAccount completes — without this, both would connect the
    // same account in parallel, leaving one interval/client permanently orphaned.
    if (this.connectingAccounts.has(account.id)) {
      console.log(`Already connecting ${logAccount(account)}, skipping duplicate`);
      return false;
    }
    this.connectingAccounts.add(account.id);
    console.log(`Connecting ${logAccount(account)} (${account.imap_host}:${account.imap_port})…`);

    // Always clean up any existing connection and interval first.
    // Previously this only ran when a connection existed, which left orphaned
    // intervals running whenever the connection died between reconnect attempts.
    await this.disconnectAccount(account.id);
    // A disconnect from here on (the account disabled or deleted while this connects, which can
    // take a minute) bumps the generation, and this connect then stops instead of setting up an
    // IDLE connection and a sync timer for an account nobody wants synced.
    const generation = this._disconnectGeneration.get(account.id) || 0;
    const superseded = () => (this._disconnectGeneration.get(account.id) || 0) !== generation;

    // Per-host persistent-connection budget (#379 Phase 2). When an operator has set a finite cap
    // for this (connection-limited) host and this account is beyond it, run poll-only instead of
    // holding an always-on IDLE connection: no entry in this.connections, just a periodic fresh
    // open→sync→close. Default cap is unlimited, so this whole branch is skipped and behavior is
    // unchanged for everyone who hasn't opted in. A lookup error fails safe to the persistent path.
    const persistentCap = this._effectivePersistentCap(account);
    if (Number.isFinite(persistentCap)) {
      const eligible = await this._isPersistentEligible(account, persistentCap).catch(() => true);
      if (!eligible) {
        if (superseded()) { this.connectingAccounts.delete(account.id); return false; }
        try { this._startPollOnly(account); }
        finally { this.connectingAccounts.delete(account.id); }
        return true;
      }
    }

    let client;
    try {
      // Inside the try: a token refresh that fails, or a host the address check refuses, must
      // release the in-progress lock and be recorded like any other failed connect. Before it
      // was, it left the account "connecting" until a restart: the health check skipped it,
      // Sync now said "Already connecting", and the user saw no error.
      // Refresh OAuth token if needed before connecting
      account = await ensureFreshToken(account);
      const { resolved, policy } = await resolveAccountHost(account);
      // Connect via the shared helper: it attaches the #360 handshake-error listener, races the
      // connect against a 30s timeout (client.connect() has none — a slow/unresponsive server like
      // purelymail on a cold start would otherwise hang forever, wedging retries while
      // connectingAccounts holds the lock), and recovers from a stalled IPv6 handshake by retrying
      // IPv4-only (#382).
      client = await connectImapClient(account, resolved,
        { enableIdle: providerProfile(account).usesIdle !== false, policy, idleKeepaliveMs: providerProfile(account).idleKeepaliveMs },
        30000, 'IMAP connect');
      if (superseded()) {
        try { client.close(); } catch { /* already closed */ }
        console.log(`Connect of ${logAccount(account)} abandoned: disconnected meanwhile`);
        return false;
      }

      // Remove from active connections the moment the server closes the socket.
      // Without this, a cleanly-closed connection lingers in this.connections and
      // every subsequent sync call either hangs (half-open TCP) or throws immediately.
      client.on('close', () => {
        if (this.connections.get(account.id) === client) {
          this.connections.delete(account.id);
          console.log(`IMAP connection closed for ${logAccount(account)}`);
        }
      });
      this._attachIdleListeners(client, account);
      this.connections.set(account.id, client);
      await this._clearAccountError(account);

      // Decide whether to auto-backfill BEFORE the initial sync below runs. For providers
      // with autoBackfillExistingOnConnect:false (e.g. PurelyMail) the gate skips backfill
      // when the account already has cached mail — but the initial INBOX sync inserts ~20
      // recent rows, so evaluating this AFTER the sync made a genuinely fresh account
      // (0 messages, e.g. right after delete + re-add) look non-empty and never backfill
      // until a manual /reindex (#354). Capturing it here preserves the "don't re-backfill
      // an established account on reconnect" intent while fixing the fresh-account case.
      const shouldBackfill = await this._shouldAutoBackfillOnConnect(account);

      // Initial sync is non-fatal — throttling or temporary IMAP errors here should
      // not prevent the account from being marked connected. The 60-second interval
      // will retry the sync on the next tick.
      try {
        await raceTimeout(this.syncFolders(account, client), 20000, 'Initial folder sync');
        this.lastFolderSyncAt.set(account.id, Date.now());
        // noBodyParts=true: consistent with the periodic sync — envelope/flags/uid only.
        // Fetching body parts on initial connect stalls on slow servers (purelymail et al).
        if (providerProfile(account).freshInboxSync) {
          await this._syncInboxWithFreshLogin(account);
        } else {
          await raceTimeout(
            this.syncMessages(account, client, 'INBOX', 20, false, true),
            40000,
            'Initial message sync',
          );
        }
        // The initial sync SUCCEEDED: that is the health proof the refusal ladder waits
        // for, so clear it now rather than leaving recovery to the next interval tick.
        // Review of this branch caught the gap: without this line the standing count
        // outlived a genuinely healthy connect by up to one tick interval, and the
        // comment promising "the first successful sync clears it" was not yet true.
        this._connectCooldown.delete(account.id);
      } catch (syncErr) {
        console.warn(`Initial sync skipped for ${logAccount(account)}: ${extractImapError(syncErr)}`);
      }

      // Disconnected during the initial sync: no backfill, pool or sync timer for it.
      if (superseded()) {
        if (this.connections.get(account.id) === client) this.connections.delete(account.id);
        try { client.close(); } catch { /* already closed */ }
        console.log(`Connect of ${logAccount(account)} abandoned: disconnected meanwhile`);
        return false;
      }

      // Pre-warm one pool connection immediately so the first email click doesn't
      // incur a cold TLS handshake. Fire-and-forget — errors are non-fatal. Skip it for
      // providers whose body fetches bypass the pool anyway (preferFreshBodyFetch, e.g.
      // PurelyMail): there it only opens an unused connection on a connection-sensitive
      // server during the startup backfill window, which is exactly the pressure we're
      // trying to reduce.
      if (shouldPrewarmPool(providerProfile(account))) {
        setImmediate(() => {
          acquirePooledClient(account)
            .then(c => releasePooledClient(account, c))
            .catch(err => console.warn(`Pool pre-warm failed for ${logAccount(account)}:`, extractImapError(err)));
        });
      }

      // Backfill uses its OWN connection so it doesn't block the sync connection.
      // backfillAllFolders runs INBOX first, then all other known folders sequentially.
      if (shouldBackfill) {
        this.backfillAllFolders(account).catch(err =>
          // Same reason as the per-folder catch below: an IMAP rejection arriving here would
          // otherwise read 'Command failed'. extractImapError falls back to err.message, so
          // the non-IMAP errors that usually land here are unchanged.
          console.error(`Backfill error for ${logAccount(account)}:`, extractImapError(err))
        );
      } else {
        logger.debug(`Backfill deferred on connect for ${logAccount(account)} — account already has cached mail`);
      }

      const intervalMs = this.userSyncIntervalMs.get(account.user_id) || 60000;
      this._startSyncInterval(account, intervalMs);
      this._startStatusWatcher(account);
      // Arm any plugin-declared background sync ticks whose isActive gate accepts this account
      // (e.g. GTD's label-folder tick when gtd_enabled). A plugin with no active tick for this
      // account starts no timer at all, so ticks stay inert when nobody uses the feature.
      // (Enabling such a feature on a live account takes effect on its next reconnect.)
      this._startPluginSyncTimers(account).catch(err => console.warn(`Plugin sync timer arm failed for ${logAccount(account)}:`, err.message));

      // Deliberately NOT clearing _connectCooldown here any more. A successful LOGIN is not
      // evidence the provider will sustain the session: #474's fourth round of logs shows
      // Yahoo accepting every reconnect, starving the session ('Connection not available'),
      // and the ladder restarting at refusal #1 forever because this line wiped the count on
      // each success. The first successful SYNC clears it (the sync tick and poll-only paths
      // below), which is the same lesson the secondary ladder taught: clear on the thing
      // that actually proves health, not on the handshake.
      this.folderStatusMonitor?.refresh(account).catch(() => {});
      console.log(`Connected account: ${logAccount(account)}`);
      this.broadcast({ type: 'account_connected', accountId: account.id }, account.user_id);
      return true;
    } catch (err) {
      const detail = extractImapError(err);
      console.error(`Failed to connect ${logAccount(account)}:`, detail);
      // On a connection-refusal/throttle, back this account off with growing delay so we
      // stop hammering a provider that's at its limit. Other errors don't set a cooldown —
      // the health check retries them normally.
      if (isAuthFailureFor(account, detail)) this._noteAuthFailure(account);
      else if (isConnectionRefusal(detail)) this._noteConnectionRefusal(account);
      await this._recordAccountError(account, detail);
      return false;
    } finally {
      // Always release the in-progress lock so future attempts (e.g. manual reconnect) can proceed
      this.connectingAccounts.delete(account.id);
    }
  }

  async disconnectAccount(accountId) {
    this._disconnectGeneration.set(accountId, (this._disconnectGeneration.get(accountId) || 0) + 1);
    const timer = this.syncIntervals.get(accountId);
    // clearTimeout works for both setTimeout and setInterval Timeout objects in Node.js
    if (timer) { clearTimeout(timer); this.syncIntervals.delete(accountId); }
    this._pollOnlyAccounts.delete(accountId); // poll-only timer lives in syncIntervals (cleared above)
    this._stopPluginSyncTimers(accountId);
    const client = this.connections.get(accountId);
    if (client) {
      this.connections.delete(accountId);
      try { client.close(); } catch { /* already disconnected */ }
    }
    this.syncThrottleSkips.delete(accountId);
    this.syncTickCount.delete(accountId);
    this.lastSyncOkAt.delete(accountId);
    // The streak describes one client's IDLE state; a reconnect gets a fresh client and must
    // start from zero, or a warning could carry over and fire against a healthy connection.
    this._idleMissStreak.delete(accountId);
    // Drop the cached sync_error state (NOT the refusal cooldown, which deliberately survives a
    // disconnect) so a re-added account writes through instead of trusting a stale cache entry.
    this._syncErrorState.delete(accountId);
    this._pendingFlagSync.delete(accountId);
    this._pendingNewMail.delete(accountId);
    this._stopStatusWatcher(accountId);
    const flagTimer = this._flagDebounceTimers.get(accountId);
    if (flagTimer) { clearTimeout(flagTimer); this._flagDebounceTimers.delete(accountId); }
    const expungeTimer = this._expungeDebounceTimers.get(accountId);
    if (expungeTimer) { clearTimeout(expungeTimer); this._expungeDebounceTimers.delete(accountId); }
    evictPool(accountId);
  }

  // Effective per-host persistent-connection cap for an account: the tighter of the env default and
  // any provider-profile cap. Infinity = unlimited (default), which short-circuits the whole
  // poll-only path in connectAccount so behavior is unchanged.
  _effectivePersistentCap(account) {
    return resolvePersistentCap(PERSISTENT_CAP_ENV, providerProfile(account).maxPersistentPerHost);
  }

  // Whether this account is within its host's persistent-connection budget. Queries the enabled
  // IMAP accounts sharing the host in a STABLE order (created_at, then id) so the same accounts
  // keep the persistent slots across restarts and reconnects rather than flip-flopping by connect
  // order. Only called when a finite cap is configured.
  async _isPersistentEligible(account, cap) {
    if (!Number.isFinite(cap)) return true;
    const host = (account.imap_host || '').toLowerCase();
    if (!host) return true;
    const rows = await query(
      "SELECT id FROM email_accounts WHERE enabled = true AND protocol = 'imap' AND lower(imap_host) = $1 ORDER BY created_at ASC NULLS FIRST, id ASC",
      [host]
    );
    return persistentEligible(rows.rows.map(r => r.id), account.id, cap);
  }

  // Run an account in poll-only mode: no persistent IDLE connection, just a periodic fresh
  // open→sync→close on the sync interval. New-mail latency becomes the sync interval (like a
  // secondary account in a desktop client), but the account stops consuming an always-on slot on a
  // connection-limited host. The timer lives in syncIntervals so disconnectAccount tears it down.
  _startPollOnly(account) {
    this._pollOnlyAccounts.add(account.id);
    console.log(`Poll-only mode for ${logAccount(account)} — ${account.imap_host} at persistent-connection budget; polling INBOX on the interval instead of holding IDLE`);
    this._clearAccountError(account).catch(() => {});
    this.broadcast({ type: 'account_connected', accountId: account.id }, account.user_id);
    // Initial poll now, then on the interval. Stagger the first tick so many demoted accounts on one
    // host don't all open at the same instant (mirrors _startSyncInterval's jitter).
    this._pollOnlyTick(account).catch(err => console.warn(`Poll-only initial sync failed for ${logAccount(account)}: ${err.message}`));
    const ms = effectiveSyncIntervalMs(account, this.userSyncIntervalMs.get(account.user_id) || 60000);
    const jitter = Math.floor(Math.random() * Math.min(ms, 30000));
    const t = setTimeout(() => {
      if (!this._pollOnlyAccounts.has(account.id)) return; // disconnected/promoted during the jitter window
      const interval = setInterval(() => {
        this._pollOnlyTick(account).catch(err => console.warn(`Poll-only sync failed for ${logAccount(account)}: ${err.message}`));
      }, ms);
      this.syncIntervals.set(account.id, interval);
    }, jitter);
    this.syncIntervals.set(account.id, t);
  }

  // One poll-only sync cycle: a single short-lived connection (drawn from the per-host background
  // budget so it can never exceed the cap) that refreshes folders occasionally and syncs INBOX,
  // then logs out. Honors the refusal cooldown and arms it on a refusal, exactly like the
  // persistent sync path. Cross-device flag changes to OLD mail are not polled here (v1); INBOX
  // new-mail and its flags are, which is what a demoted secondary account needs.
  async _pollOnlyTick(account) {
    if (this.syncingAccounts.has(account.id)) return;
    const cd = this._connectCooldown.get(account.id);
    if (cd && Date.now() < cd.until) return;
    this.syncingAccounts.add(account.id);
    const host = (account.imap_host || '').toLowerCase();
    let client = null;
    let slotHeld = false;
    let disconnectAfter = false;
    try {
      // Settings and tokens as they are now, as on a persistent connection's tick.
      if (!(await this._refreshLiveAccount(account))) { disconnectAfter = true; return; }
      await this._bgConnSem.acquire(host);
      slotHeld = true;
      const fresh = await raceTimeout(ensureFreshToken(account), 15000, 'Poll-only token refresh');
      const { resolved, policy } = await raceTimeout(resolveAccountHost(fresh), 15000, 'Poll-only host resolve');
      client = await connectImapClient(fresh, resolved, { enableIdle: false, policy }, 30000, 'Poll-only connect');

      const folderMs = this.userFolderSyncIntervalMs.has(account.user_id)
        ? this.userFolderSyncIntervalMs.get(account.user_id)
        : DEFAULT_FOLDER_SYNC_INTERVAL_MS;
      if (folderSyncDue(folderMs, this.lastFolderSyncAt.get(account.id))) {
        this.lastFolderSyncAt.set(account.id, Date.now());
        await raceTimeout(this.syncFolders(fresh, client), 20000, 'Poll-only folder sync')
          .then(() => this.broadcast({ type: 'folders_synced', accountId: account.id }, account.user_id))
          .catch(err => console.warn(`Poll-only folder sync failed for ${logAccount(account)}: ${err.message}`));
      }

      const syncResult = await raceTimeout(
        this.syncMessages(fresh, client, 'INBOX', 20, false, true),
        40000,
        'Poll-only INBOX sync',
      );
      this.lastSyncOkAt.set(account.id, Date.now());
      this._connectCooldown.delete(account.id);
      await this._clearAccountError(account);
      if ((syncResult?.insertedCount || 0) > 0 && !syncResult?.broadcastedNewMessages) {
        this.broadcast({ type: 'sync_complete', accountId: account.id }, account.user_id);
      }
    } catch (err) {
      const detail = extractImapError(err);
      const refused = isConnectionRefusal(detail);
      // Auth first: a rejected password is permanent until someone fixes it, so it takes the
      // long ladder rather than retrying every 30 seconds. Same order as connectAccount.
      if (isAuthFailureFor(account, detail)) this._noteAuthFailure(account);
      else if (refused) this._noteConnectionRefusal(account);
      console.warn(`Poll-only sync error for ${logAccount(account)}: ${detail}`);
      // Surface only what we actually backed off on. Gated (unlike the connect paths, which
      // record any failure) because this catch also fires on ordinary slow ticks, and one
      // timed-out poll must not paint a working account red in the sidebar.
      // Auth failures are recorded too: they arm a cooldown measured in hours, so leaving the
      // sidebar green would be silent degradation of exactly the kind this project avoids.
      if (refused || isAuthFailureFor(account, detail)) await this._recordAccountError(account, detail);
    } finally {
      // close(), not logout(): LOGOUT is a command and queues behind whatever wedged the
      // transport, and the semaphore slot and sync guard below are only released after it.
      // A hung logout here stalls background work for every account on this host. Same
      // lesson as _syncTick.
      if (client) { try { client.close(); } catch { /* already closed */ } }
      if (slotHeld) this._bgConnSem.release(host);
      this.syncingAccounts.delete(account.id);
      if (disconnectAfter) {
        console.log(`Disconnecting ${logAccount(account)}: the account was removed or disabled`);
        await this.disconnectAccount(account.id);
      }
    }
  }

  async disconnectUser(userId) {
    try {
      const result = await query(
        "SELECT id FROM email_accounts WHERE user_id = $1 AND protocol = 'imap'",
        [userId]
      );
      await Promise.all(result.rows.map(a => this.disconnectAccount(a.id)));
    } catch (err) {
      console.error(`disconnectUser error for user ${userId}:`, err.message);
    }
  }

  // Arm/extend an account's connection-refusal backoff. Shared by connectAccount, the
  // interval reconnect, AND the fresh-login sync path so all three back off identically
  // instead of hammering a provider that's at its connection limit. Returns the delay in ms.
  _noteAuthFailure(account) {
    const failures = (this._connectCooldown.get(account.id)?.failures || 0) + 1;
    const ms = authCooldownMs(failures);
    // Same map as refusals, so the health check, connectAccount and the poll-only tick all
    // honor it without changes. Only the ladder differs.
    this._connectCooldown.set(account.id, { until: Date.now() + ms, failures });
    console.warn(`Authentication failed for ${logAccount(account)} — backing off ${Math.round(ms / 60000)}m (attempt #${failures}); fix the credentials to retry sooner`);
    return ms;
  }

  // Cleared when a human explicitly changes the account, so fixing a password retries at once
  // instead of waiting out a cooldown that may be hours long.
  clearConnectCooldown(accountId) {
    this._connectCooldown.delete(accountId);
    // The secondary backoff goes too. This is the explicit human action (editing the account,
    // pressing Reconnect), and leaving folder counts and prefetch frozen for up to the 15
    // minute cap after the user has asked for a retry makes the button look broken.
    this._secondaryCooldown.delete(accountId);
  }

  // Whether the account has a live IMAP session (logged in), for the sign-in flow to report.
  isConnected(accountId) {
    return this.connections.has(accountId);
  }

  // Forget the account's recorded error before an explicit retry whose outcome is reported
  // back (Try again in the sign-in flow): a failure recorded after this is the retry's own,
  // never the one from before. Deleting the cached state makes the next record write through
  // even when the text is the same.
  //
  // A record that was in flight when this ran must not leave its text in the cache: its UPDATE
  // may land before this one, and a cached copy would then hide the next identical failure.
  // The forget count tells _recordAccountError to skip caching a write it started before.
  async forgetAccountError(accountId, userId) {
    this._errorForgets.set(accountId, (this._errorForgets.get(accountId) || 0) + 1);
    this._syncErrorState.delete(accountId);
    await query('UPDATE email_accounts SET sync_error = NULL, sync_error_code = NULL WHERE id = $1', [accountId]);
    this._syncErrorState.delete(accountId);
    // Open account lists drop the old error too ('account_connected' clears it client-side).
    if (userId !== undefined) this.broadcast({ type: 'account_connected', accountId }, userId);
  }


  // Arm/extend the backoff for secondary connections. Same ladder as _noteConnectionRefusal,
  // deliberately a different map: only a successful secondary connection clears this, so a
  // provider that keeps refusing them climbs 30s, 60s, 120s, ... instead of oscillating at the
  // base delay forever. Live sync is unaffected and keeps its own cooldown.
  _noteSecondaryRefusal(account) {
    const failures = (this._secondaryCooldown.get(account.id)?.failures || 0) + 1;
    const ms = connectCooldownMs(failures);
    this._secondaryCooldown.set(account.id, { until: Date.now() + ms, failures });
    console.warn(`Secondary connection refused for ${logAccount(account)}: backing off ${Math.round(ms / 1000)}s (refusal #${failures})`);
    return ms;
  }

  // Cleared only by a secondary connection that actually succeeded.
  _clearSecondaryCooldown(accountId) {
    this._secondaryCooldown.delete(accountId);
  }

  // Is either backoff currently holding this account's secondary connections shut? Secondary
  // work honors the live-sync cooldown too: if the provider is refusing the sync connection,
  // opening a background one on top of it is the last thing that helps.
  _secondaryConnectBlocked(accountId) {
    const now = Date.now();
    for (const map of [this._connectCooldown, this._secondaryCooldown]) {
      const cd = map.get(accountId);
      if (cd && now < cd.until) return cd;
    }
    return null;
  }

  // Whether a body prefetch (a list row the pointer rests on, #677) may fetch from the mail server:
  // 'yes'; 'later' while the secondary backoff is armed; or 'never', for a provider whose body
  // fetches open a login of their own (PurelyMail), or one with a single pooled connection (Yahoo),
  // where a click would queue behind the prefetch. It is a guess at a click, so it never adds to a
  // provider's trouble or stands in a click's way.
  prefetchBodyVerdict(account) {
    const profile = providerProfile(account);
    if (profile.preferFreshBodyFetch) return 'never';
    if (Math.min(POOL_SIZE, profile.poolSize ?? POOL_SIZE) <= 1) return 'never';
    if (this._secondaryConnectBlocked(account.id)) return 'later';
    return 'yes';
  }

  // Everything a successful RECONNECT is allowed to clean up. Deliberately the account
  // error only: the refusal ladder is NOT cleared by a login, because #474's provider
  // accepts every login and starves the session after, which kept the ladder at
  // "refusal #1" forever. A successful sync clears it. Extracted so a test can pin the
  // absence: review found that restoring the old delete here survived the whole suite.
  async _onReconnectSuccess(account) {
    await this._clearAccountError(account);
  }

  _noteConnectionRefusal(account) {
    const failures = (this._connectCooldown.get(account.id)?.failures || 0) + 1;
    const ms = connectCooldownMs(failures);
    this._connectCooldown.set(account.id, { until: Date.now() + ms, failures });
    console.warn(`Connection refused for ${logAccount(account)} — backing off ${Math.round(ms / 1000)}s (refusal #${failures})`);
    return ms;
  }

  // Persist an account failure so the UI can show it, and push it to the client live. Every path
  // that gives up on an account routes through here — connect, reconnect, the persistent sync
  // tick, and the poll-only tick — so a failure is visible whichever one hit it. Previously only
  // connectAccount recorded, so which of two accounts on the same dead host showed an error came
  // down to whether it happened to fail during a cold connect or a reconnect.
  //
  // De-duplicated against the last persisted value: a host that stays down re-enters this on
  // every retry for as long as the outage lasts, and rewriting the same string each time is pure
  // write amplification. Never throws — every caller is already inside an error path.
  async _recordAccountError(account, rawDetail) {
    // What kind of failure this is, for the UI to say what to do (sync_error_code). An auth
    // failure caused by a refresh that already failed for good is recorded as that refresh.
    const { code, detail } = classifyAccountError(account, rawDetail, { authFailure: isAuthFailure(rawDetail) });
    // The same text with a new code (a connection error that becomes "sign in again" once the
    // token is no longer fresh) is a change the UI must see: de-duplicate on both.
    const recorded = `${code}\u0000${detail}`;
    if (this._syncErrorState.get(account.id) === recorded) return;
    // Hold back a failure that is likely to heal itself. Only RECOVERABLE failures are
    // deferred: an authentication or configuration failure will never clear on its own and is
    // reported immediately, because it is the user who has to act on it. A recoverable failure
    // re-enters this method on each retry (see the reconnect path), so a host that stays down
    // crosses the threshold on its next attempt rather than being silently swallowed.
    const streak = (this._accountErrorStreak.get(account.id) || 0) + 1;
    this._accountErrorStreak.set(account.id, streak);
    if (isConnectionRefusal(detail) && streak < ACCOUNT_ERROR_MIN_STREAK) return;
    try {
      const forgets = this._errorForgets?.get(account.id);
      await query('UPDATE email_accounts SET sync_error = $1, sync_error_code = $3 WHERE id = $2', [detail, account.id, code]);
      // Not cached when forgetAccountError ran meanwhile: the row may hold its NULL instead.
      if (this._errorForgets?.get(account.id) === forgets) this._syncErrorState.set(account.id, recorded);
      this.broadcast({ type: 'account_error', accountId: account.id, error: detail, code }, account.user_id);
    } catch (err) {
      // Leave _syncErrorState untouched so the next failure retries the write.
      console.warn(`Could not record sync_error for ${logAccount(account)}: ${err.message}`);
    }
  }

  // Clear a recorded failure on the success side of every path that can record one. Skipped when
  // the account is already known-clear, so the sync tick doesn't issue a redundant UPDATE per
  // account per tick (every 10s on freshInboxSync providers). Only broadcasts on a real
  // error -> clear transition; the frontend maps 'account_connected' to clearing sync_error.
  async _clearAccountError(account) {
    // Reset the streak before the early return: a success ends the run of failures whether or
    // not one of them was ever surfaced, otherwise deferred failures accumulate across hours of
    // healthy operation and the next isolated refusal reports immediately.
    this._accountErrorStreak.delete(account.id);
    const prev = this._syncErrorState.get(account.id);
    if (prev === null) return;
    try {
      await query('UPDATE email_accounts SET sync_error = NULL, sync_error_code = NULL WHERE id = $1', [account.id]);
      this._syncErrorState.set(account.id, null);
      if (typeof prev === 'string') {
        this.broadcast({ type: 'account_connected', accountId: account.id }, account.user_id);
      }
    } catch (err) {
      console.warn(`Could not clear sync_error for ${logAccount(account)}: ${err.message}`);
    }
  }

  async _syncInboxWithFreshLogin(account) {
    let client = null;
    try {
      const fresh = await raceTimeout(ensureFreshToken(account), 15000, 'Fresh sync token refresh');
      const { resolved, policy } = await raceTimeout(resolveAccountHost(fresh), 15000, 'Fresh sync host resolve');
      client = await connectImapClient(fresh, resolved, { policy }, 30000, 'Fresh sync connect');
      // syncMessages' own CONDSTORE modseq check is the "did anything change?" gate: it returns
      // cheaply when HIGHESTMODSEQ is unchanged, and runs the delta fetch on ANY change. We used
      // to pre-gate on a UID-watermark search here, but that only detected NEW mail — a flag
      // change (read/star on another device) has no new UID, so it was skipped entirely and the
      // desktop stayed stale until a manual refresh. modseq bumps on flag changes too, so
      // deferring the decision to syncMessages catches them.
      return await raceTimeout(
        this.syncMessages(account, client, 'INBOX', 20, false, true),
        55000,
        'Fresh sync wall-clock',
      );
    } finally {
      if (client) { try { client.close(); } catch { /* already closed */ } }
    }
  }

  async _shouldAutoBackfillOnConnect(account) {
    const profile = providerProfile(account);
    if (profile.autoBackfillExistingOnConnect !== false) return true;
    const existing = await query('SELECT 1 FROM messages WHERE account_id = $1 LIMIT 1', [account.id]);
    return existing.rows.length === 0;
  }

  // Extracted sync tick — runs on every interval tick for an account.
  async _syncTick(account) {
    const skips = this.syncThrottleSkips.get(account.id) || 0;
    if (skips > 0) {
      this.syncThrottleSkips.set(account.id, skips - 1);
      return;
    }
    if (this.syncingAccounts.has(account.id)) return;
    this.syncingAccounts.add(account.id);
    this.syncStartedAt.set(account.id, Date.now());
    let activeClient = null;
    let usedFreshSyncClient = false;
    let disconnectAfter = false;
    let syncResult;
    try {
      activeClient = this.connections.get(account.id);
      // The account this tick syncs with: the object the interval and the IDLE listeners share,
      // kept current by _refreshLiveAccount below and by a reconnect writing into it.
      let syncAccount = account;
      if (!activeClient) {
        // Respect the connection-refusal cooldown — the 60s sync interval must NOT hammer a
        // provider that's rejecting connections just because the socket dropped. connectAccount
        // and the health check honor the same cooldown; this closes the interval bypass.
        const cd = this._connectCooldown.get(account.id);
        if (cd && Date.now() < cd.until) return;
        // Participate in the same lock as connectAccount()/health-check so a
        // concurrent reconnect can't create a second client that overwrites and
        // orphans this one (which would leak the IMAP connection + IDLE listeners).
        if (this.connectingAccounts.has(account.id)) return; // another path is reconnecting; skip this tick
        this.connectingAccounts.add(account.id);
        console.log(`Reconnecting ${logAccount(account)}...`);
        // Kept outside the race so a timeout can force-close a half-open client.
        let pendingClient = null;
        try {
          // The setup steps (DB query, token refresh, host resolution) are otherwise
          // un-timeout-guarded; a hang in any would never reach the finally, leaving
          // connectingAccounts set — which silently freezes future sync ticks (the skip guard
          // above) and the health check (it skips accounts mid-connect) for this account. Bound
          // them together, then connect via the shared helper which owns the connect timeout and
          // the IPv4 fallback (#382) — a single all-encompassing race would otherwise cut the
          // fallback attempt short.
          const setup = await raceTimeout((async () => {
            const accountResult = await query('SELECT * FROM email_accounts WHERE id = $1', [account.id]);
            // Bail if the account was deleted OR disabled since this reconnect was queued.
            // The staleness check schedules a reconnect via setTimeout that disconnectAccount
            // cannot cancel, so a user disabling a stuck account must not be silently revived.
            if (!accountResult.rows.length || !accountResult.rows[0].enabled) return null;
            const freshAccount = await ensureFreshToken(accountResult.rows[0]);
            const { resolved, policy } = await resolveAccountHost(freshAccount);
            return { freshAccount, resolved, policy };
          })(), 20000, 'Reconnect setup');
          if (!setup) return; // account deleted/disabled mid-reconnect
          pendingClient = await connectImapClient(setup.freshAccount, setup.resolved,
            { enableIdle: providerProfile(setup.freshAccount).usesIdle !== false, policy: setup.policy, idleKeepaliveMs: providerProfile(setup.freshAccount).idleKeepaliveMs },
            30000, 'Reconnect');
          activeClient = pendingClient;
          // Into the object this interval holds, so later ticks and the IDLE listeners below
          // share the reconnect's account data (see _refreshLiveAccount).
          syncAccount = Object.assign(account, setup.freshAccount);
          activeClient.on('close', () => {
            if (this.connections.get(account.id) === activeClient) {
              this.connections.delete(account.id);
            }
          });
          // NB: the 'error' listener is attached before connect() inside the IIFE above
          // (#360) — activeClient is that same pendingClient, so it's already covered here.
          this._attachIdleListeners(activeClient, syncAccount);
          this.connections.set(account.id, activeClient);
          await this._onReconnectSuccess(account);
          console.log(`Reconnected ${logAccount(syncAccount)}`);
        } catch (reconnErr) {
          const detail = extractImapError(reconnErr);
          // Back off on a connection-refusal so the interval stops hammering — mirrors connectAccount.
          if (isAuthFailureFor(account, detail)) this._noteAuthFailure(account);
          else if (isConnectionRefusal(detail)) this._noteConnectionRefusal(account);
          console.error(`Reconnect failed for ${logAccount(account)}:`, detail);
          // A failed reconnect is the same class of failure as a failed first connect, so record
          // it exactly as connectAccount does. This was the gap: an account whose host died
          // mid-session only ever failed here, so it kept looking healthy in the sidebar while
          // silently serving stale mail.
          await this._recordAccountError(account, detail);
          // Force-close a client left mid-connect when the timeout fired so it doesn't
          // linger as an orphaned socket.
          if (pendingClient) { try { pendingClient.close(); } catch { /* already closed */ } }
          return;
        } finally {
          this.connectingAccounts.delete(account.id);
        }
      } else if (!(await this._refreshLiveAccount(account))) {
        // Deleted or disabled while connected, or connected by a connect that finished after
        // the disconnect did: nothing else tears this connection and its timer down.
        disconnectAfter = true;
        return;
      }
      // Honor the connection-refusal cooldown on the sync path itself, not just on reconnect.
      // freshInboxSync providers (PurelyMail) keep the persistent connection open and sync via
      // a brand-new login every tick, so a refused fresh login never passes through the
      // reconnect gate above — without this check the 10s poll would keep hammering a provider
      // that's rejecting logins. Cleared on any healthy sync (below) and on a good reconnect.
      const syncCd = this._connectCooldown.get(account.id);
      if (syncCd && Date.now() < syncCd.until) return;
      // noBodyParts=true: envelope/flags/uid only — avoids slow servers timing out on body fetches.
      // PurelyMail's long-lived sessions can go "deaf" while a brand-new login sees current
      // mail; use a fresh login for the periodic backstop so missed IDLE events are caught on
      // the user's sync interval instead of waiting for the 3-minute staleness probe.
      if (providerProfile(syncAccount).freshInboxSync) {
        usedFreshSyncClient = true;
        syncResult = await this._syncInboxWithFreshLogin(syncAccount);
      } else {
        // Wall-clock timeout guards against half-open TCP sockets, which imapflow can otherwise
        // wait on for its 5-minute socketTimeout (it has no per-command timeout).
        syncResult = await Promise.race([
          this.syncMessages(syncAccount, activeClient, 'INBOX', 20, false, true),
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error('Sync wall-clock timeout (55s)')), 55000)
          ),
        ]);
      }
      // Mark a successful sync tick — the health check uses this to spot a connected
      // account whose syncs have silently stalled (stale/half-open connection).
      this.lastSyncOkAt.set(account.id, Date.now());
      // Healthy again — clear any refusal backoff so the failure count resets and a later
      // refusal starts from the base delay rather than a still-escalated one. No-op when unset.
      this._connectCooldown.delete(account.id);
      await this._clearAccountError(account);
      if ((syncResult?.insertedCount || 0) > 0 && !syncResult?.broadcastedNewMessages) {
        this.broadcast({ type: 'sync_complete', accountId: account.id }, account.user_id);
      }

      const ticks = (this.syncTickCount.get(account.id) || 0) + 1;
      this.syncTickCount.set(account.id, ticks);

      // Periodic folder-structure refresh (LIST + upsert). Without this, folders
      // created/renamed in other clients only appear on reconnect.
      const folderMs = this.userFolderSyncIntervalMs.has(syncAccount.user_id)
        ? this.userFolderSyncIntervalMs.get(syncAccount.user_id)
        : DEFAULT_FOLDER_SYNC_INTERVAL_MS;
      if (folderSyncDue(folderMs, this.lastFolderSyncAt.get(account.id))) {
        this.lastFolderSyncAt.set(account.id, Date.now());
        try {
          // Timeboxed like the initial connect sync — a hung LIST on a flaky
          // connection must not stall the sync tick. Isolated so a timeout logs
          // and the rest of the tick (flag poll, reconcile) still runs.
          await raceTimeout(this.syncFolders(syncAccount, activeClient), 20000, 'Periodic folder sync');
          this.broadcast({ type: 'folders_synced', accountId: account.id }, syncAccount.user_id);
        } catch (err) {
          console.warn(`Periodic folder sync failed for ${logAccount(syncAccount)}:`, err.message);
        }
        // Server-side spam filtering deposits mail straight into Junk (bypassing INBOX), so the
        // INBOX-only live sync never pulls it. Poll the spam folder on this same slow cadence, in
        // the background on its own pooled connection (per-host-capped via _bgConnSem) so it
        // neither blocks the tick nor disturbs the INBOX IDLE connection. Fire-and-forget;
        // _syncSpamFolder handles its own errors.
        setImmediate(() => this._syncSpamFolder(syncAccount).catch(() => {}));
      }

      // Some providers (e.g. Google) don't push flag changes via IDLE — poll on the
      // provider's configured cadence. Others (Dovecot, iCloud) push via `flags`,
      // but if a flag event fired while this sync was running it was deferred into
      // _pendingFlagSync rather than dropped — drain it now.
      const hasPending = this._pendingFlagSync.has(account.id);
      const syncProfile = providerProfile(syncAccount);
      const flagPollEvery = Math.max(1, Number(syncProfile.flagPollEveryTicks) || 1);
      if ((!syncProfile.pushesFlags && ticks % flagPollEvery === 0) || hasPending) {
        this._pendingFlagSync.delete(account.id);
        setImmediate(() => {
          this._syncFlagsForRange(syncAccount).catch(err =>
            console.warn(`Post-sync flags error for ${logAccount(syncAccount)}:`, err.message)
          );
        });
      }

      // Reconcile remote deletes every 10 successful ticks (~10 min at 60 s interval).
      // Uses a pooled connection so it never blocks the sync client.
      if (ticks % 10 === 0) {
        setImmediate(() => {
          this.reconcileDeletes(syncAccount).catch(err =>
            console.error(`Reconcile error for ${logAccount(syncAccount)}:`, err.message)
          );
        });
      }
    } catch (err) {
      const detail = extractImapError(err);
      console.error(`Sync error for ${logAccount(account)}:`, detail);
      if (detail.includes('THROTTLED') || detail.includes('throttl')) {
        this.syncThrottleSkips.set(account.id, 4);
      }
      // A refusal on the sync path (notably the fresh-login poll, which never reaches the
      // reconnect gate) must arm the same backoff the connect paths use — otherwise the poll
      // keeps hammering a provider that's refusing logins. Honored by the check above next tick.
      if (isAuthFailureFor(account, detail)) {
        this._noteAuthFailure(account);
        // Recorded as well as backed off: the auth ladder runs to six hours, and an account
        // that has stopped syncing for that long must say so in the sidebar rather than sit
        // quietly green. A rejected password is not a transient the user should have to guess at.
        await this._recordAccountError(account, detail);
      } else if (isConnectionRefusal(detail)) {
        this._noteConnectionRefusal(account);
        // Surface what we backed off on, for the same reason as the poll-only tick: gated on the
        // refusal so a one-off 'Sync wall-clock timeout' doesn't flag an otherwise healthy account.
        await this._recordAccountError(account, detail);
      }
      // Identity-guard: the staleness check may have deleted this connection out from
      // under a hung sync, and a fresh reconnect (health check / another tick) may already
      // occupy the map slot. Only tear down the client THIS tick owned — never a healthy
      // successor connection.
      const dead = this.connections.get(account.id);
      if (!usedFreshSyncClient && dead && dead === activeClient) {
        this.connections.delete(account.id);
        // LOGOUT queues behind the hung command; destroy the transport so the
        // abandoned sync actually stops before another connection retries it.
        try { dead.close(); } catch { /* already closed */ }
      }
    } finally {
      this.syncingAccounts.delete(account.id);
      this.syncStartedAt.delete(account.id);
      if (disconnectAfter) {
        console.log(`Disconnecting ${logAccount(account)}: the account was removed or disabled`);
        await this.disconnectAccount(account.id);
      } else {
        this._syncAgainIfMailArrived(account);
      }
    }
  }

  // New mail that arrived while a sync was running (the `exists` listener queued it): sync once more.
  _syncAgainIfMailArrived(account) {
    if (!this._pendingNewMail.delete(account.id)) return;
    console.log(`IMAP EXISTS: new mail for ${logAccount(account)} arrived during a sync, syncing again`);
    setImmediate(() => {
      this._syncTick(account).catch(err =>
        console.warn(`IDLE-triggered sync error for ${logAccount(account)}:`, err.message)
      );
    });
  }

  // Bulk-apply is_read/is_starred from a fetched {uid, isRead, isStarred}[] onto existing rows
  // in `folder`. Preserves the 30-second optimistic-change guard so a just-made local read/star
  // isn't clobbered by a stale server value, and only touches rows whose flags actually differ.
  // Returns the number of rows changed. Shared by _syncFlagsForRange and the delta flag scan so
  // the flag-conflict logic lives in exactly one place.
  async _applyFlagUpdates(account, folder, flagsToUpdate) {
    if (!flagsToUpdate.length) return 0;
    const uids    = flagsToUpdate.map(f => f.uid);
    const reads   = flagsToUpdate.map(f => f.isRead);
    const starred = flagsToUpdate.map(f => f.isStarred);
    const result = await query(`
      UPDATE messages SET
        is_read = CASE
          WHEN messages.read_changed_at IS NOT NULL
               AND NOW() - messages.read_changed_at < interval '30 seconds'
          THEN messages.is_read
          ELSE updates.is_read
        END,
        is_starred = CASE
          WHEN messages.star_changed_at IS NOT NULL
               AND NOW() - messages.star_changed_at < interval '30 seconds'
          THEN messages.is_starred
          ELSE updates.is_starred
        END
      FROM (
        SELECT unnest($1::bigint[])  AS uid,
               unnest($2::boolean[]) AS is_read,
               unnest($3::boolean[]) AS is_starred
      ) AS updates
      WHERE messages.account_id = $4
        AND messages.folder = $5
        AND messages.uid = updates.uid
        AND (
          (
            messages.star_changed_at IS NULL
            OR NOW() - messages.star_changed_at >= interval '30 seconds'
          ) AND messages.is_starred != updates.is_starred
          OR (
            messages.read_changed_at IS NULL
            OR NOW() - messages.read_changed_at >= interval '30 seconds'
          ) AND messages.is_read != updates.is_read
        )`,
      [uids, reads, starred, account.id, folder]
    );
    return result.rowCount;
  }

  // Lightweight flag-only sync: fetch uid+flags for the last 200 messages in INBOX
  // and bulk-update is_read / is_starred in the DB.
  //
  // Uses a POOL connection (not the sync connection) so it never contends with
  // the persistent sync client or disrupts its IDLE cycle.
  //
  // Called in two paths:
  //   1. IMAP IDLE `flags` event — debounced 500 ms (covers Dovecot, iCloud, PurelyMail)
  //   2. After every _syncTick for Gmail — Gmail does not push flag changes via IDLE
  async _syncFlagsForRange(account) {
    // If a full sync is running, queue this for after the sync completes rather than
    // dropping it. Phase 2 only covers the last 20 messages; IDLE flag events for
    // messages 21-200 would be silently lost without this.
    if (this.syncingAccounts.has(account.id)) {
      this._pendingFlagSync.add(account.id);
      return;
    }

    try {
      await withFreshClient(account, async (client) => {
        const lock = await client.getMailboxLock('INBOX');
        try {
          const mailbox = client.mailbox;
          if (!mailbox || !mailbox.exists) return;

          const seqCount = 200;
          const fetchRange = mailbox.exists > seqCount
            ? `${mailbox.exists - seqCount + 1}:${mailbox.exists}`
            : '1:*';

          const flagsToUpdate = [];
          for await (const msg of client.fetch(fetchRange, { uid: true, flags: true })) {
            flagsToUpdate.push({
              uid: msg.uid,
              isRead: msg.flags.has('\\Seen'),
              isStarred: msg.flags.has('\\Flagged'),
            });
          }

          if (flagsToUpdate.length === 0) return;

          const changed = await this._applyFlagUpdates(account, 'INBOX', flagsToUpdate);
          if (changed > 0) {
            console.log(`Flag sync: ${changed} flag change(s) for ${logAccount(account)}, broadcasting`);
            this.broadcast({ type: 'flags_synced', accountId: account.id }, account.user_id);
            // A read/star flip on an INBOX row changes GTD-relevant state (section thread-unread
            // counts, the Inbox pill badge, two-way GTD entry star). This reactive/poll flag path is a
            // mutation the periodic GTD tick — which syncs only the label folders, never INBOX —
            // won't otherwise surface, so refresh GTD section data like the other mutation paths. Gated:
            // inert for non-GTD accounts (cached config). See emitSectionsChanged.
            await emitSectionsChanged(this.pluginFacade, account, changed);
          }
        } finally {
          lock.release();
        }
      });
    } catch (err) {
      console.warn(`Flag range sync error for ${logAccount(account)}:`, err.message);
    }
  }

  // The account object a connection was given holds its settings and tokens, and the sync
  // interval and the IDLE listeners keep it for as long as the connection lives: a settings change
  // reconnects only for credentials and hosts. Each tick re-reads the row into it, so a change to
  // spam filtering or categorization applies on the next tick, and a pool connection grown from a
  // tick refreshes an OAuth token with the current refresh token, not a rotated-away one. Resolves
  // false when the account is gone or disabled. A failed read keeps what it has.
  async _refreshLiveAccount(account) {
    let row;
    try {
      ({ rows: [row] } = await query('SELECT * FROM email_accounts WHERE id = $1', [account.id]));
    } catch {
      return true;
    }
    if (!row || !row.enabled) return false;
    Object.assign(account, row);
    return true;
  }

  _startSyncInterval(account, ms) {
    ms = effectiveSyncIntervalMs(account, ms);
    // Stagger the first tick by a random offset within [0, min(ms, 30s)] so that
    // many accounts starting simultaneously (e.g. after a container restart) don't
    // all hit their mail servers at the same instant.
    const jitter = Math.floor(Math.random() * Math.min(ms, 30000));
    const t = setTimeout(() => {
      if (!this.syncIntervals.has(account.id)) return; // disconnected during jitter window
      this._syncTick(account);
      const interval = setInterval(() => this._syncTick(account), ms);
      this.syncIntervals.set(account.id, interval);
    }, jitter);
    this.syncIntervals.set(account.id, t);
  }

  // Arm every plugin-declared background sync tick that is active for this account. A plugin
  // declares one via a `sync: { intervalMs?, isActive?(ctx), tick(ctx) }` descriptor on its
  // manifest; `ctx` is { mgr: this.pluginFacade, account }. Each armed tick mirrors _startSyncInterval
  // (jittered first fire, then a steady interval) and is keyed `${accountId}::${pluginId}` so
  // several plugins — and several accounts — coexist and tear down independently. A plugin whose
  // isActive rejects this account (e.g. GTD when gtd_enabled is false) arms nothing, so ticks
  // stay fully inert when unused. tick(ctx) owns its own error handling; we still guard the
  // dispatch so a throwing/rejecting tick can never crash the timer.
  async _startPluginSyncTimers(account) {
    for (const plugin of pluginRegistry.list()) {
      const sync = plugin.sync;
      if (!sync || typeof sync.tick !== 'function') continue;
      // isActive may be async (GTD's per-account enable now lives in the plugin config store, not
      // on the account row), so await it — a false gate arms nothing, keeping ticks inert when unused.
      try { if (sync.isActive && !(await sync.isActive({ account }))) continue; } catch { continue; }
      const key = `${account.id}::${plugin.id}`;
      const intervalMs = sync.intervalMs || DEFAULT_PLUGIN_SYNC_INTERVAL_MS;
      const fire = () => {
        try { Promise.resolve(sync.tick({ mgr: this.pluginFacade, account })).catch(err => console.warn(`Plugin ${plugin.id} sync tick error for ${logAccount(account)}:`, err.message)); }
        catch (err) { console.warn(`Plugin ${plugin.id} sync tick error for ${logAccount(account)}:`, err.message); }
      };
      const jitter = Math.floor(Math.random() * Math.min(intervalMs, 30000));
      const t = setTimeout(() => {
        if (!this.pluginSyncIntervals.has(key)) return; // disconnected during jitter window
        fire();
        const interval = setInterval(fire, intervalMs);
        this.pluginSyncIntervals.set(key, interval);
      }, jitter);
      this.pluginSyncIntervals.set(key, t);
    }
  }

  // Tear down every plugin sync timer armed for this account (all `${accountId}::*` keys).
  _stopPluginSyncTimers(accountId) {
    const prefix = `${accountId}::`;
    for (const [key, timer] of this.pluginSyncIntervals) {
      if (key.startsWith(prefix)) { clearTimeout(timer); this.pluginSyncIntervals.delete(key); }
    }
  }

  // Cheap change fingerprint for one folder's rows — a generic sync-capability primitive plugin
  // ticks use to decide whether a folder actually changed. Advances when a row is inserted,
  // removed, moved in/out, or flipped read/unread. SUM(uid) catches same-count membership churn
  // (one in, one out) that COUNT alone would miss.
  async folderFingerprint(accountId, folder) {
    const { rows } = await query(
      `SELECT COUNT(*)::int AS n,
              COUNT(*) FILTER (WHERE NOT is_read)::int AS unread,
              COALESCE(SUM(uid), 0)::text AS uidsum,
              COALESCE(MAX(uid), 0)::text AS maxuid
       FROM messages
       WHERE account_id = $1 AND folder = $2 AND is_deleted = false`,
      [accountId, folder]
    );
    const r = rows[0] || {};
    return `${r.n}:${r.unread}:${r.uidsum}:${r.maxuid}`;
  }

  // Sync one folder on a pooled connection — a generic sync-capability primitive plugin ticks
  // use to refresh a label folder without disturbing the persistent IDLE sync client. Testable:
  // a plugin tick can mock this away instead of exercising a live IMAP pool.
  async syncFolderViaPool(account, folder) {
    return withFreshClient(account, (client) =>
      this.syncMessages(account, client, folder, 100, false, true));
  }

  // Called when a user changes their sync interval preference — replaces running
  // intervals for all their active accounts without disconnecting.
  async updateSyncIntervalForUser(userId, newMs) {
    this.userSyncIntervalMs.set(userId, newMs);
    const result = await query(
      "SELECT * FROM email_accounts WHERE user_id = $1 AND enabled = true AND protocol = 'imap'",
      [userId]
    );
    for (const acc of result.rows) {
      if (this.syncIntervals.has(acc.id)) {
        clearTimeout(this.syncIntervals.get(acc.id));
        this.syncIntervals.delete(acc.id);
        this._startSyncInterval(acc, newMs);
      }
    }
  }

  // Called when a user changes their folder-structure sync preference. Purely a
  // map update — the folder sync piggybacks on _syncTick behind a time gate, so
  // there are no timers to re-arm. 0 disables the periodic folder sync.
  updateFolderSyncIntervalForUser(userId, newMs) {
    this.userFolderSyncIntervalMs.set(userId, newMs);
  }

  scheduleCountRefresh(accountId, folders = []) {
    if (!accountId) return;
    this.folderStatusMonitor.noteChangedFolders(accountId, folders);
    if (this._statusAccountTimers.has(accountId)) return;
    this._statusAccountTimers.set(accountId, setTimeout(() => {
      this._statusAccountTimers.delete(accountId);
      query("SELECT * FROM email_accounts WHERE id=$1 AND enabled AND protocol='imap'", [accountId])
        .then(({ rows }) => { if (rows[0]) return this.folderStatusMonitor.refresh(rows[0], { force: true }); })
        .catch(err => console.warn('Post-mutation count refresh:', err.message));
    }, 5000));
  }

  async _withCountClient(account, fn) {
    const host = (account.imap_host || '').toLowerCase();
    // The folder-status pass runs over the shared body pool instead of a fresh login per
    // cycle. On Yahoo the fresh path was refused, re-armed its ladder, and retried at the
    // ~16-minute cap forever (#474 round 5); everywhere else it was a new login per account
    // every minute, ~22,000 a day on nine accounts, while each account already held live
    // sessions (#787). The pooled client may have a mailbox selected, and Yahoo answers
    // STATUS of that mailbox from the session's frozen view, so acquirePooledClient
    // refreshes it first. The ladder is owned by acquirePooledClient's gate: a reused
    // session proves nothing about whether LOGINS are welcome, so this path neither clears
    // nor arms it, and gate errors propagate to the monitor's own backoff.
    if (providerProfile(account).freshStatusLogin !== true) {
      await this._bgConnSem.acquire(host, { timeoutMs: 30000 });
      try {
        if (this._secondaryConnectBlocked(account.id) && !hasIdlePooledClient(connectionPools, account.id)) {
          throw new Error('Provider connection cooldown active');
        }
        const { rows: [current] } = await query('SELECT * FROM email_accounts WHERE id=$1 AND enabled', [account.id]);
        if (!current) return;
        return await withFreshClient(current, fn);
      } finally {
        this._bgConnSem.release(host);
      }
    }
    await this._bgConnSem.acquire(host, { timeoutMs: 30000 });
    let client;
    try {
      const cooldown = this._secondaryConnectBlocked(account.id);
      if (cooldown) throw new Error('Provider connection cooldown active');
      const { rows: [current] } = await query('SELECT * FROM email_accounts WHERE id=$1 AND enabled', [account.id]);
      if (!current) return;
      const fresh = await raceTimeout(ensureFreshToken(current), 15000, 'Count token refresh');
      const { resolved, policy } = await raceTimeout(resolveAccountHost(fresh), 15000, 'Count host resolve');
      client = await connectImapClient(fresh, resolved, { policy }, 25000, 'Folder status connect');
      // Cleared here rather than after fn: the provider accepting the LOGIN is the whole
      // signal this backoff tracks. Work failing afterwards (an integrity pass, a mailbox
      // that will not open) says nothing about whether secondary connections are welcome,
      // and clearing later would leave the backoff armed after a login that plainly worked.
      this._clearSecondaryCooldown(account.id);
      return await fn(client);
    } catch (err) {
      const countDetail = extractImapError(err);
      // Both an outright refusal and a rejected AUTHENTICATE take the SECONDARY ladder.
      //
      // A genuinely wrong password is not missed by this: connectAccount, the reconnect path
      // and the poll-only tick all call _noteAuthFailure themselves, and they own the long
      // 5m-to-6h ladder because they are the account's real login. Routing a secondary
      // failure there instead would let one refused background connection pause periodic sync
      // for at least five minutes, escalating toward hours, on an account whose own login is
      // working. Yahoo answers a burst of concurrent logins with [AUTHENTICATIONFAILED]
      // Invalid credentials on exactly such an account (#474), so that is not a theoretical
      // case, and it is the reverse of what this backoff is for: hold back the background
      // work, never the user's mail.
      if (isAuthFailure(countDetail) || isConnectionRefusal(countDetail)) {
        this._noteSecondaryRefusal(account);
      }
      throw err;
    } finally {
      if (client) { try { client.close(); } catch { /* already closed */ } }
      this._bgConnSem.release(host);
    }
  }

  _queueObservedFolder(account, path, status) {
    const profile = providerProfile(account);
    // Observe counts for every selectable folder, but preserve deliberate Gmail view exclusions.
    if (profile.skipFolderPatterns.some(p => path.toLowerCase().includes(p)) || profile.skipFolderNames.includes(path.toLowerCase())) return false;
    const key = `${account.id}:${path}`;
    if (Date.now() < (this._statusSyncBackoff.get(key)?.until || 0)) return false;
    if (this._statusSyncRunning.has(key) || this.backfillRunning.has(key) || this.onDemandSyncing.has(key)) return false;
    // At most one integrity worker per account, including time queued for host admission.
    if ([...this._statusSyncRunning].some(k => k.startsWith(`${account.id}:`))) return false;
    this._statusSyncRunning.add(key);
    query('UPDATE folders SET status_sync_attempted_at=NOW() WHERE account_id=$1 AND path=$2', [account.id, path])
      .then(() => this._refreshObservedFolder(account, path, status))
      .then(complete => {
        if (complete) this._statusSyncBackoff.delete(key);
        else this._noteIntegrityRetry(key);
      })
      .catch(err => {
        this._noteIntegrityRetry(key);
        // extractImapError, not err.message: this path runs IMAP commands, so a rejection is
        // the generic 'Command failed' until the server's own text is pulled out.
        console.warn(`Folder integrity sync failed for account ${account.id}: ${extractImapError(err)}`);
      })
      .finally(() => this._statusSyncRunning.delete(key));
    return true;
  }

  _noteIntegrityRetry(key) {
    const failures = (this._statusSyncBackoff.get(key)?.failures || 0) + 1;
    // Phantom UIDs / persistently unfetchable mail must not create an expensive repair loop.
    this._statusSyncBackoff.set(key, { failures,
      until: Date.now() + Math.min(15 * 60000, 60000 * 2 ** Math.min(failures - 1, 4)) });
  }

  async _refreshObservedFolder(account, path, observed) {
    let complete = false;
    let missing = false;
    let expired = false;
    let flagsCovered = false;
    let storedFlagModseq = null;
    await this._withCountClient(account, async client => {
      // Entire operation is bounded and the finally in _withCountClient destroys a hung transport.
      try { await raceTimeout((async () => {
        await this.syncMessages(account, client, path, 100, false, true);
        const lock = await client.getMailboxLock(path);
        try {
          if (String(client.mailbox?.uidValidity) !== String(observed.uidValidity)) return;
          const cutoff = new Date();

          // Flag state, only when it can be had at a sane cost. The full scan is what made
          // this pass impossible on a large folder: measured on a 34,159 message PurelyMail
          // INBOX, FETCH 1:* of flags needs ~13.5 minutes against a 60 second budget, while
          // UID SEARCH returns the whole membership in 11.5s and a CONDSTORE CHANGEDSINCE
          // fetch costs 3.1s. See planIntegrityFlagScan.
          const condstore = Boolean(client.capabilities?.has?.('CONDSTORE'));
          if (condstore) {
            const { rows: fRows } = await query(
              'SELECT status_synced_modseq FROM folders WHERE account_id=$1 AND path=$2 AND uid_validity=$3',
              [account.id, path, String(observed.uidValidity)]
            );
            storedFlagModseq = fRows[0]?.status_synced_modseq ?? null;
          }
          const plan = planIntegrityFlagScan({
            condstore, storedModseq: storedFlagModseq,
            serverModseq: client.mailbox?.highestModseq, exists: client.mailbox.exists,
          });

          const flags = [];
          let fullScanDeferred = false;
          // The full scan doubles as an independent second view of the UID set. Only a pass
          // that has it may delete cached rows; see below.
          let fetched = null;
          // An empty folder is fully verified for free: the server says it holds nothing and
          // SEARCH agrees below, so pruning what we cached for it is safe and needs no scan.
          if (client.mailbox.exists === 0) fetched = new Set();
          if (plan === 'full') {
            // Fully drain this iterator before taking any destructive cache action. A failed
            // FETCH must never masquerade as an empty folder or advance a checkpoint.
            const scan = (async () => {
              for await (const m of client.fetch('1:*', { uid: true, flags: true })) {
                flags.push({ uid: m.uid, isRead: m.flags.has('\\Seen'), isStarred: m.flags.has('\\Flagged') });
              }
            })();
            // Its own sub-budget. A folder can be under the affordability threshold and still
            // crawl on a slow or throttled server: the measured PurelyMail rate was about 42
            // messages a second, so even 2,000 messages can eat most of the 60s budget. The
            // sentinel is RESOLVED rather than thrown, so a genuine FETCH error still
            // propagates and is never mistaken for slowness.
            scan.catch(() => {});
            const outcome = await Promise.race([
              scan,
              new Promise(res => setTimeout(() => res(FLAG_SCAN_TIMED_OUT), FLAG_SCAN_TIMEOUT_MS)),
            ]);
            if (outcome === FLAG_SCAN_TIMED_OUT) {
              // Degrade to a membership-only pass: no strong snapshot, so no pruning, and the
              // watermark is withheld so the next pass retries this range.
              flags.length = 0;
              fullScanDeferred = true;
              console.warn(`Integrity flag scan deferred for ${logAccount(account)}/${path}: over ${FLAG_SCAN_TIMEOUT_MS}ms — pass abandoned, nothing verified, retrying next cycle`);
            } else {
              fetched = new Set(flags.map(f => f.uid));
              if (fetched.size !== client.mailbox.exists) throw new Error('Incomplete folder flag snapshot');
            }
          } else if (plan === 'changedsince') {
            // Same sub-budget as the full scan: CHANGEDSINCE is only cheap if the server honors
            // it, and advertising CONDSTORE is not a promise that it will (iCloud returns the
            // entire mailbox, measured 22,904 messages for a 5-modseq window). It covers the
            // whole mailbox, or a recent UID window on a server that ignores changedSince (see
            // flagScanLowUid): a sub-budget alone bounds the wait, not the work.
            const uidNext = Number(client.mailbox?.uidNext) || 0;
            const deltaLow = flagScanLowUid(account, uidNext - 1);
            const delta = (async () => {
              for await (const m of client.fetch(`${deltaLow}:*`, { uid: true, flags: true }, { uid: true, changedSince: BigInt(storedFlagModseq) })) {
                flags.push({ uid: m.uid, isRead: m.flags.has('\\Seen'), isStarred: m.flags.has('\\Flagged') });
              }
            })();
            delta.catch(() => {});
            const deltaOutcome = await Promise.race([
              delta,
              new Promise(res => setTimeout(() => res(FLAG_SCAN_TIMED_OUT), FLAG_SCAN_TIMEOUT_MS)),
            ]);
            const deltaExists = Number(client.mailbox?.exists) || 0;
            if (deltaOutcome === FLAG_SCAN_TIMED_OUT) {
              noteChangedSinceScan(account, { lowUid: deltaLow, exists: deltaExists, timedOut: true });
              flags.length = 0;
              fullScanDeferred = true;
              console.warn(`Integrity delta flag scan deferred for ${logAccount(account)}/${path}: over ${FLAG_SCAN_TIMEOUT_MS}ms`);
            } else {
              noteChangedSinceScan(account, { lowUid: deltaLow, returned: flags.length, exists: deltaExists });
            }
          }

          // A deferred scan leaves its FETCH still running and still owning the connection's
          // command queue: imapflow serializes commands, so a SEARCH issued now would simply
          // queue behind the fetch we just gave up on and burn the outer budget anyway. End
          // the pass instead and retry next tick. Nothing is checkpointed, so nothing is
          // claimed to be verified. Folders large enough to skip the scan entirely never
          // reach here, which is the case this whole change is for.
          //
          // And the transport must end WITH the pass (review of round 5): on the fresh
          // path the caller's finally destroyed it anyway, but on the pooled path this
          // client may be the account's ONLY pooled session, and returning normally
          // here would put it back idle with the abandoned FETCH still in flight — the
          // next acquirer (a body click, the staleness probe) queues behind a command
          // nobody is waiting on and times out. Closing it lets the pool's close handler
          // evict it; the next task grows a fresh session through the gate. release() in
          // the finally below is pure state cleanup and is safe on a closed client.
          if (fullScanDeferred) {
            try { client.close(); } catch { /* already closed */ }
            return;
          }
          // Advance the flag watermark unless a full scan was cut short. 'skip' seeds it on
          // purpose: without a baseline a large folder can never reach the cheap CHANGEDSINCE
          // path, so it would stay on the expensive plan forever. Seeding means flag changes
          // from before the seed are not applied BY THIS PASS, which costs nothing real: the
          // ordinary sync path runs its own modseq-aware flag scan every tick and owns flag
          // freshness. What it buys is that every later pass costs ~3s instead of skipping.
          // A deferred scan returned above, so reaching here means the flags are covered.
          flagsCovered = true;

          const uids = await client.search({ all: true }, { uid: true });
          if (!Array.isArray(uids)) throw new Error('Incomplete folder UID snapshot');
          const server = new Set(uids);
          if (fetched) {
            // Strongest available check: two independent server views, a message-record FETCH
            // and an index SEARCH, must describe the same set. Equal totals alone cannot
            // establish that a concurrent expunge plus arrival left the same UIDs.
            if (server.size !== fetched.size || [...server].some(uid => !fetched.has(uid))) {
              throw new Error('Folder membership changed during integrity sync');
            }
          } else if (server.size !== client.mailbox.exists) {
            // Without that second view, the count the server reported at SELECT is the check
            // we can afford. It catches a mailbox moving under us, which is enough to trust
            // the set for GAP DETECTION. It is deliberately not trusted for deletion.
            throw new Error('Folder membership changed during integrity sync');
          }
          if (expired) throw new Error('Folder integrity sync expired');
          let changed = await this._applyFlagUpdates(account, path, flags);
          const { rows } = await query('SELECT uid, synced_at, is_read, is_deleted FROM messages WHERE account_id=$1 AND folder=$2', [account.id, path]);
          const local = new Set(rows.map(r => Number(r.uid)));
          // Read state the flag scans never pulled (a change elsewhere that their range or
          // watermark skipped) shows up as an unread count that differs from the server's, and
          // nothing above repairs it. One UNSEEN search does, cheaply and server-side: rows the
          // server lists whose read state disagrees with it are set to the server's, except a
          // change made here in the last 30 s (still being pushed) or a uid a move is using.
          // Only uids in the membership snapshot are touched, so mail arriving after it is not.
          const localUnread = rows.reduce((n, r) => n + (!r.is_read && !r.is_deleted && server.has(Number(r.uid)) ? 1 : 0), 0);
          // Not while a mark-all-read is still writing \Seen to the server in chunks: the rows
          // not reached yet would be set back to unread once its 30 s window lapsed.
          if (Number.isSafeInteger(observed.unseen) && observed.unseen !== localUnread
              && !this._markingAllRead?.has(`${account.id}\n${path}`)) {
            if (expired) throw new Error('Folder integrity sync expired');
            const unseen = await client.search({ seen: false }, { uid: true });
            if (Array.isArray(unseen)) {
              const unseenSet = new Set(unseen);
              const disagree = rows.filter(r => server.has(Number(r.uid)) && !r.is_deleted
                && Boolean(r.is_read) === unseenSet.has(Number(r.uid))
                && !this._isMoveUidGuarded(account.id, path, Number(r.uid))).map(r => Number(r.uid));
              if (disagree.length) {
                const healed = await query(
                  `UPDATE messages SET is_read = NOT (uid = ANY($3::bigint[]))
                   WHERE account_id=$1 AND folder=$2 AND uid = ANY($4::bigint[])
                     AND is_read = (uid = ANY($3::bigint[]))
                     AND (read_changed_at IS NULL OR NOW() - read_changed_at >= interval '30 seconds')`,
                  [account.id, path, unseen, disagree]
                );
                if (healed.rowCount) {
                  changed += healed.rowCount;
                  console.log(`Integrity pass for ${logAccount(account)}/${path}: read state of ${healed.rowCount} message(s) set to the server's (unread ${localUnread} here, ${observed.unseen} on the server)`);
                }
              }
            }
          }
          // UIDs the server lists but has repeatedly refused to hand over do not count as a
          // gap. Without this the pair (integrity check, backfill) loops forever on them:
          // the check finds them missing, the backfill asks and gets nothing, and the next
          // check finds them missing again. Observed on iCloud, 35 cycles in five hours.
          const suppressed = await suppressedUids(account.id, path, observed.uidValidity);
          missing = hasRealGap(server, local, suppressed);
          // Deleting a cached row is the one irreversible thing this pass does, so it happens
          // only on a pass that held the full two-view snapshot above. A cheap pass still
          // detects and backfills gaps, which is non-destructive; it just does not prune.
          // The practical effect is that a folder too large to scan cheaply keeps rows for
          // messages deleted elsewhere until a scan is affordable, which is a far better
          // failure than pruning against a set we could not corroborate.
          const gone = fetched
            ? rows.filter(r => !server.has(Number(r.uid)) && (!r.synced_at || new Date(r.synced_at) < cutoff)
                && !this._isMoveUidGuarded(account.id, path, Number(r.uid))).map(r => Number(r.uid))
            : [];
          if (expired) throw new Error('Folder integrity sync expired');
          if (gone.length) {
            const deleted = await query('DELETE FROM messages WHERE account_id=$1 AND folder=$2 AND uid=ANY($3::bigint[]) AND (synced_at IS NULL OR synced_at < $4) AND EXISTS (SELECT 1 FROM folders WHERE account_id=$1 AND path=$2 AND uid_validity=$5) RETURNING thread_key', [account.id, path, gone, cutoff, String(observed.uidValidity)]);
            try {
              await recountFolderRows(account.id, path);
            } finally {
              notifyMessageRowsDeleted(account, deleted.rows, path);
            }
          }
          if (changed || gone.length) {
            this.broadcast({ type: 'flags_synced', accountId: account.id }, account.user_id);
            await emitSectionsChanged(this.pluginFacade, account, changed + gone.length);
          }
          complete = !missing;
        } finally { lock.release(); }
      })(), 60000, 'Folder integrity sync'); } finally { expired = true; }
    });
    if (missing) {
      console.warn(`Folder integrity gap detected for account ${account.id}; scheduling UID backfill`);
      await this._bgConnSem.acquire((account.imap_host || '').toLowerCase());
      try { await this.backfillMessages(account, path); }
      finally { this._bgConnSem.release((account.imap_host || '').toLowerCase()); }
      // Backfill is best-effort; only a subsequent verified membership pass can checkpoint it.
    }
    if (complete) {
      // Hold the flag watermark back when the scan did not cover it, so the next pass
      // re-requests that modseq range instead of skipping over changes we never applied.
      // Everything else about the observation is still verified and worth checkpointing.
      await checkpointFolderStatus(account.id, path,
        flagsCovered ? observed : { ...observed, highestModseq: storedFlagModseq });
    }
    return complete;
  }

  async syncFolders(account, client) {
    try {
      const mailboxes = await client.list();
      for (const mb of mailboxes) {
        // \Noselect (e.g. Gmail's "[Gmail]" parent) and \NonExistent mailboxes cannot be
        // SELECTed. Persist that so role resolvers never route to them and the folder-mapping
        // UI can hide them — see migration 0047 and mailUtils.mappedFolderUsable.
        // Attributes are atoms, so case-insensitive (RFC 3501 §9): QQ Mail lists its "Other
        // folders" parent as \NoSelect, and a case-sensitive check sent it STATUS every cycle (#914).
        const attrs = new Set([...(mb.flags || [])].map(f => String(f).toLowerCase()));
        const noSelect = attrs.has('\\noselect') || attrs.has('\\nonexistent');
        await query(`
          INSERT INTO folders (account_id, path, name, delimiter, special_use, no_select)
          VALUES ($1, $2, $3, $4, $5, $6)
          ON CONFLICT (account_id, path) DO UPDATE
          SET name = $3, special_use = $5, no_select = $6, updated_at = NOW()
        `, [account.id, mb.path, mb.name, mb.delimiter, mb.specialUse || null, noSelect]);
      }
      // Many IMAP servers omit INBOX from LIST responses (it is implicit per RFC 3501).
      // Without a row in folders, subfolders like INBOX/Work have no parent in the map
      // and fall to the sidebar root instead of nesting correctly.
      if (!mailboxes.some(mb => mb.path === 'INBOX')) {
        const delimiter = mailboxes[0]?.delimiter || '/';
        await query(`
          INSERT INTO folders (account_id, path, name, delimiter, special_use)
          VALUES ($1, 'INBOX', 'INBOX', $2, NULL)
          ON CONFLICT (account_id, path) DO NOTHING
        `, [account.id, delimiter]);
      }
      // Prune rows for folders that no longer exist on the server (renamed or
      // deleted by another client, or left behind by a pre-fix subtree rename).
      // Without this, ghost folders duplicate the sidebar tree and every sync
      // tick keeps trying — and failing — to open their stale paths.
      // Guarded on a non-empty LIST so a pathological empty response can't
      // wipe the account's folder tree.
      if (mailboxes.length > 0) {
        const pruned = await query(
          `DELETE FROM folders
           WHERE account_id = $1 AND path != 'INBOX' AND NOT (path = ANY($2))
           RETURNING path`,
          [account.id, mailboxes.map(mb => mb.path)]
        );
        // Drop the cached messages too, on the same evidence that removed the folder.
        // This comment used to claim orphaned rows "stop syncing once their folder row is
        // gone"; they do not. reconcileDeletes derives its folder list from message rows, so
        // stranded rows kept it opening a mailbox the server had deleted, and because that
        // open always failed it could never learn the messages were gone and clean them up.
        // The rows kept the error alive and the error protected the rows.
        if (pruned.rows.length) {
          const paths = pruned.rows.map(r => r.path);
          const dropped = await query(
            'DELETE FROM messages WHERE account_id = $1 AND folder = ANY($2) RETURNING folder, thread_key',
            [account.id, paths]
          );
          notifyMessageRowsDeleted(account, dropped.rows);
          console.log(`Folder sync for ${logAccount(account)}: dropped ${paths.length} folder(s) no longer on the server (${paths.join(', ')}) and ${dropped.rowCount} cached message(s)`);
        }
      }
    } catch (err) {
      console.error(`Folder sync error for ${logAccount(account)}:`, err.message);
    }
  }

  // prefetchBody: fetch and cache message bodies during sync.
  // Set to false for the initial connect sync to avoid stalling on slow IMAP servers
  // (e.g. purelymail.com times out fetching 8 body parts × 50 messages).
  // Periodic interval syncs set this to true so bodies get cached incrementally.
  //
  // Gmail is treated specially: body parts are never fetched during sync because Gmail
  // throttles heavily on BODY[] requests.  Messages still appear in the list (metadata
  // comes from ENVELOPE); snippets and bodies are populated by the backfill instead.
  // noBodyParts: skip ALL body part fetches (uid/flags/envelope/bodyStructure only).
  // Used for the periodic sync interval so slow servers like purelymail.com don't time out
  // fetching 3+ body parts × 50 messages.  Snippets come from backfill or on-demand fetches.

  /**
   * v0.2 antispam: hand a freshly-inserted message to the classification
   * pipeline. Fire-and-forget — the sync/backfill loop must never be blocked by
   * a classifier failure, and only accounts with antispam_enabled take part
   * (the pipeline re-checks the per-user master switch as well).
   *
   * Shared by BOTH ingest paths: syncMessages (new mail via IDLE/poll, with the
   * body) and backfillMessages (initial population, manual reindex, UIDVALIDITY
   * recovery — subject/attachment signals only, since the backfill may not have
   * fetched bodies). Without the backfill call site a reindex-classified mailbox
   * silently skipped classification entirely.
   *
   * The backfill passes `deferAutoMove`, so a reindex tags its whole history
   * without moving any of it: hundreds of concurrent moves would compete for the
   * 2 pooled connections (each overflow loser opening a fresh login). The verdict
   * and the deferred intent are persisted; the move stays a property of normal
   * ingest. PR review, 2026-09-15.
   *
   * @param {Object} account — the account row (needs id + antispam_enabled)
   * @param {string} messageId — messages.id of the inserted row
   * @param {Object} parsed — parsed message (parsedHeaders feed the auth gate)
   * @param {Object} [opts]
   *   @param {boolean} [opts.deferAutoMove=false] — tag only, never move (backfill)
   */
  maybeClassifyNewMessage(account, messageId, parsed, { deferAutoMove = false } = {}) {
    if (!account?.antispam_enabled) return;
    classifyAndTagMessage(messageId, {
      headers: parsed?.parsedHeaders || [],
      deferAutoMove,
      imap: {
        // Serialized per account (AUTO_MOVE_MAX_CONCURRENT_PER_ACCOUNT): the
        // classification above keeps running concurrently, only the IMAP move is
        // queued, so a burst of classified messages cannot fan out that many
        // moves — and fresh overflow logins — at the provider.
        moveMessage: async (acct, uid, fromFolder, toFolder) => {
          const key = acct?.id || account.id;
          await this._autoMoveSem.acquire(key, { timeoutMs: AUTO_MOVE_QUEUE_TIMEOUT_MS });
          try {
            return await this.moveMessage(acct, uid, fromFolder, toFolder);
          } finally {
            this._autoMoveSem.release(key);
          }
        },
        // With this account's full row, which the pool needs to log in.
        syncFolderOnDemand: (_acct, folder, options) => this.syncFolderOnDemand(account, folder, options),
        broadcast: (...args) => this.broadcast(...args),
        _guardMoveUid: (...args) => this._guardMoveUid(...args),
        _unguardMoveUid: (...args) => this._unguardMoveUid(...args),
      },
    }).catch(err => {
      console.warn(`spam auto-classification failed (msg ${messageId}):`, err.message);
    });
  }

  // The account's own new-mail notification toggle, read fresh from the DB so a change takes
  // effect on the next arrival without a reconnect. Defaults to enabled on any error, so a
  // transient DB failure never silently drops notifications.
  async _notificationsEnabled(accountId) {
    try {
      const r = await query('SELECT notifications_enabled FROM email_accounts WHERE id = $1', [accountId]);
      return r.rows[0]?.notifications_enabled !== false;
    } catch {
      return true;
    }
  }

  async syncMessages(account, client, folder = 'INBOX', limit = 50, prefetchBody = true, noBodyParts = false) {
    const provider = providerProfile(account);

    try {
      const selectedBefore = client.mailbox;
      const lock = await client.getMailboxLock(folder);
      try {
        // The same mailbox object means no SELECT ran, so on a long-lived session the view
        // may be frozen and the UID phase below would see no new mail (see
        // refreshSelectedMailbox).
        if (selectedBefore && client.mailbox === selectedBefore) await refreshSelectedMailbox(client);
        const mailbox = client.mailbox;
        // A missing mailbox is unknown, never proof of an empty mailbox.
        if (!mailbox) return { insertedCount: 0, broadcastedNewMessages: false };

        // UIDVALIDITY check — detects server-side mailbox rebuilds (migration, restore).
        // If UIDVALIDITY changed, all stored UIDs for this folder are invalid; purge them
        // and let backfill re-populate from the new UID epoch.
        const currentValidity = mailbox.uidValidity ? Number(mailbox.uidValidity) : null;
        // CONDSTORE HIGHESTMODSEQ read at SELECT time (M). ImapFlow auto-enables CONDSTORE on
        // connect, so this is populated on any server that supports it and null otherwise —
        // in which case delta sync transparently falls back to the full UID/sequence phases.
        // Kept as a BigInt (or null); never coerced to a JS Number (modseq can exceed 2^53).
        const serverModseq = mailbox.highestModseq ?? null;
        let storedModseq = null;        // decimal string from the DB, or null (no baseline yet)
        let uidValidityChanged = false; // true resets the modseq baseline (epoch changed)
        let storedNotifyFrom;           // folders.notify_from_uid: undefined (no row) or null = never looked
        let storedNotifyValidity;       // the UIDVALIDITY that boundary belongs to
        if (currentValidity) {
          const foldRow = await query(
            'SELECT uid_validity, highest_modseq, notify_from_uid, notify_uid_validity FROM folders WHERE account_id = $1 AND path = $2',
            [account.id, folder]
          );
          const storedValidity = foldRow.rows[0]?.uid_validity ? Number(foldRow.rows[0].uid_validity) : null;
          storedModseq = foldRow.rows[0]?.highest_modseq ?? null;
          storedNotifyFrom = foldRow.rows[0]?.notify_from_uid;
          storedNotifyValidity = foldRow.rows[0]?.notify_uid_validity;
          if (storedValidity !== null && storedValidity !== currentValidity) {
            uidValidityChanged = true;
            recordSyncSignal('uidvalidity_change', { accountId: account.id });
            console.warn(`UIDVALIDITY changed for ${logAccount(account)}/${folder}: ${storedValidity} → ${currentValidity}. Purging stale messages and re-backfilling.`);
            const purged = await purgeFolderMessageRows(account, folder);
            // The stored modseq belongs to the OLD UIDVALIDITY epoch and is no longer
            // comparable — clear it so the next sync re-seeds cleanly from the new epoch.
            await query('UPDATE folders SET highest_modseq = NULL WHERE account_id = $1 AND path = $2', [account.id, folder]);
            storedModseq = null;
            // A UIDVALIDITY purge drops every row for this folder — including any GTD thread's copy
            // here — so refresh GTD section data like the other sync-delete paths. Backfill re-populates
            // below; the emit just avoids a stale gap. See emitSectionsChanged.
            await emitSectionsChanged(this.pluginFacade, account, purged.rowCount);
            // Route through the per-host backfill cap too: a provider-side mailbox rebuild
            // can reset UIDVALIDITY across many accounts/folders at once, which would
            // otherwise flood connections on exactly the many-account-per-provider setup the
            // cap protects. Acquire at the call site (not inside backfillMessages) —
            // backfillAllFolders already holds the slot while calling it per folder, so an
            // internal acquire would self-deadlock at the limit.
            const reindexHost = (account.imap_host || '').toLowerCase();
            setImmediate(async () => {
              await this._bgConnSem.acquire(reindexHost);
              try {
                await this.backfillMessages(account, folder);
              } catch (err) {
                console.error(`Post-UIDVALIDITY backfill error for ${logAccount(account)}/${folder}:`, err.message);
              } finally {
                this._bgConnSem.release(reindexHost);
              }
            });
          }
        }

        // Which mail may alert (#912): only what arrived after MailFlow first looked at this
        // folder. The first look, and the first after a UIDVALIDITY change, records the folder's
        // UIDNEXT; mail below it was already there, so a first sync (a new account, or the purge
        // above) stores it without notifying, while mail that lands during that sync is above it
        // and alerts as usual. Recorded before the empty-mailbox return below, so mail arriving
        // in a folder that was empty at the first look still alerts. 0 alerts for everything:
        // folders from before this, and a server that reports no UIDVALIDITY or UIDNEXT.
        // The boundary belongs to the UIDVALIDITY it was taken under, so a change noticed first
        // by backfill, which purges and stamps the folder too, still counts as a first look here.
        // Of two first looks racing on different connections, the one stored first stands.
        let notifyFromUid = 0;
        if (currentValidity && storedNotifyFrom != null && String(storedNotifyValidity) === String(currentValidity)) {
          notifyFromUid = Number(storedNotifyFrom) || 0;
        } else if (currentValidity && mailbox.uidNext) {
          const firstLook = await query(`
            INSERT INTO folders (account_id, path, name, notify_from_uid, notify_uid_validity) VALUES ($1, $2, $2, $3, $4)
            ON CONFLICT (account_id, path) DO UPDATE SET notify_from_uid = $3, notify_uid_validity = $4
            WHERE folders.notify_from_uid IS NULL OR folders.notify_uid_validity IS DISTINCT FROM $4
            RETURNING notify_from_uid
          `, [account.id, folder, Number(mailbox.uidNext), currentValidity]);
          if (firstLook.rows[0]) {
            notifyFromUid = Number(firstLook.rows[0].notify_from_uid);
          } else {
            const { rows: [stored] } = await query(
              'SELECT notify_from_uid FROM folders WHERE account_id = $1 AND path = $2 AND notify_uid_validity = $3',
              [account.id, folder, currentValidity]);
            notifyFromUid = Number(stored?.notify_from_uid) || 0;
          }
        }

        // Handle empty mailboxes after checking the UID epoch, so an empty rebuilt
        // mailbox cannot leave old UIDs associated with the new epoch.
        if (mailbox.exists === 0) {
          await query(`UPDATE folders SET total_count=0, unread_count=0,
            uid_validity=COALESCE($3, uid_validity) WHERE account_id=$1 AND path=$2`,
          [account.id, folder, currentValidity]);
          await stampLastSync(account.id);
          return { insertedCount: 0, broadcastedNewMessages: false };
        }

        // mailbox.unseen from IMAP SELECT is the sequence number of the first unseen
        // message, NOT the count of unread messages.  Compute the real count from the
        // messages table for local diagnostics; displayed counts use independent STATUS samples.
        const { rows: [ucRow] } = await query(
          `SELECT COUNT(*) FILTER (WHERE is_read = false) AS n FROM messages WHERE account_id = $1 AND folder = $2`,
          [account.id, folder]
        );
        const dbUnreadCount = parseInt(ucRow.n || 0);
        await query(`
          INSERT INTO folders (account_id, path, name, total_count, unread_count, uid_validity)
          VALUES ($1, $2, $2, $3, $4, $5)
          ON CONFLICT (account_id, path) DO UPDATE
          SET unread_count = $4, uid_validity = COALESCE($5, folders.uid_validity), updated_at = NOW()
        `, [account.id, folder, 0, dbUnreadCount, currentValidity]);

        // Omit body parts for providers that throttle BODY[] fetches, and when
        // noBodyParts is set. Envelope/flags/uid/bodyStructure always fetched.
        const fetchQuery = {
          uid: true, flags: true, envelope: true,
          bodyStructure: true,
          size: true,
          internalDate: true,
          headers: true,
        };
        if (provider.fetchBody && !noBodyParts) {
          fetchQuery.bodyParts = BODY_PREFETCH_PARTS;
        }

        // Highest UID we already have in DB for this account/folder — used as the
        // watermark for Phase 1 new-message detection.
        const { rows: [{ max_uid }] } = await query(
          'SELECT COALESCE(MAX(uid), 0) as max_uid FROM messages WHERE account_id = $1 AND folder = $2',
          [account.id, folder]
        );
        const maxKnownUid = Number(max_uid);

        let newMessages = [];
        let insertedCount = 0;
        let broadcastedNewMessages = false;

        // Inbox-ingest facts core hands to plugins after this batch (via the `inboxIngest` hook):
        //   • newInboxIds — the id of every row this sync newly inserts into INBOX, read or unread.
        //     Kept separate from `newMessages` (which is unread-only for notifications) because an
        //     inbound message already \Seen on another device must still let a plugin re-evaluate
        //     its thread according to the plugin's current policy.
        //   • ingestDeletedIds — only the ids the block-list / inbox rules genuinely DELETED
        //     (expunged / dropped) from INBOX, so a plugin can exclude them; a rule-MOVED reply is
        //     intentionally kept — its thread still needs re-evaluating even though it was filed
        //     elsewhere.
        // `wantsInboxIngest` gates all of this on there being an active inbox-ingest plugin for
        // THIS account (GTD's handler is active only when gtd_enabled), so a mailbox with no such
        // plugin collects nothing and issues no extra queries — identical to the pre-plugin gate.
        const wantsInboxIngest = folder === 'INBOX' && await pluginRegistry.hasActiveAsync('inboxIngest', { account });
        const newInboxIds = [];
        const ingestDeletedIds = new Set();

        // Insert/update a single fetched message and track it as new if appropriate.
        // Called from both Phase 1 and Phase 2; ON CONFLICT handles deduplication so
        // a message processed in both phases is never double-counted.
        const processMsg = async (msg) => {
          try {
            const parsed = await parseMessage(msg);
            enrichParsedMetadata(parsed, {
              accountEmail: account.email_address,
              accountName: account.name,
              senderName: account.sender_name,
              folderPath: folder,
              sentFolderPath: account.folder_mappings?.sent,
            });
            if (!parsed.uid) {
              console.warn(`Message sync skipped: IMAP FETCH returned no UID for ${account.email}/${folder}`);
              return;
            }
            let safeHtml = null, text = null, atts = attachmentsFromStructure(msg);
            // A deferred body is fetched when the message is opened (extractBodyFromMsg).
            const body = prefetchBody && provider.fetchBody ? extractBodyFromMsg(msg) : null;
            if (body && !body.deferred) {
              safeHtml = body.html ? sanitizeEmail(body.html) : null;
              text = body.text;
              atts = body.attachments;
            }
            const msgId = sanitizeStr(parsed.messageId);
            const inReplyTo = sanitizeStr(parsed.inReplyTo);
            const refs = sanitizeStr(parsed.references);
            const threadId = await computeThreadId(account.id, msgId, inReplyTo, refs, sanitizeStr(parsed.subject),
              { fromEmail: parsed.fromEmail, to: parsed.to, cc: parsed.cc, own: account.email_address,
                isBulk: parsed.isBulk });

            // Upsert only this server UID. Shared Message-IDs do not prove a move,
            // including self-mail and duplicate deliveries within one mailbox.

            let msgCategory = null;
            if (account.categorization_enabled || await getGlobalCategorizationEnabled(account.user_id)) {
              try {
                const socialDomains = await loadSocialDomains(account.user_id);
                msgCategory = classifyMessage(parsed.parsedHeaders, parsed.fromEmail, socialDomains);
                if (msgCategory === 'primary') msgCategory = null;
              } catch { /* non-fatal — leave category NULL */ }
            }

            const result = await query(`
              INSERT INTO messages (
                account_id, uid, folder, message_id, subject,
                from_name, from_email, to_addresses, cc_addresses,
                reply_to, in_reply_to,
                date, snippet, is_read, is_starred, has_attachments, flags,
                body_html, body_text, attachments,
                thread_references, thread_id, is_bulk, category,
                list_unsubscribe, list_unsubscribe_post, delivery_addresses,
                sender_name, sender_email,
                forwarded_from_name, forwarded_from_email, forwarded_via, provider_msgid
              ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33)
              ON CONFLICT (account_id, uid, folder) DO UPDATE
              SET provider_msgid = COALESCE(EXCLUDED.provider_msgid, messages.provider_msgid),
                  subject = CASE
                    WHEN EXCLUDED.subject IS NOT NULL
                         AND EXCLUDED.subject != ''
                         AND EXCLUDED.subject != '(no subject)'
                    THEN EXCLUDED.subject
                    ELSE messages.subject
                  END,
                  from_name = COALESCE(NULLIF(EXCLUDED.from_name, ''), messages.from_name),
                  from_email = COALESCE(NULLIF(EXCLUDED.from_email, ''), messages.from_email),
                  to_addresses = CASE
                    WHEN EXCLUDED.to_addresses::text IS NOT NULL AND EXCLUDED.to_addresses::text <> '[]'
                    THEN EXCLUDED.to_addresses
                    ELSE messages.to_addresses
                  END,
                  cc_addresses = CASE
                    WHEN EXCLUDED.cc_addresses::text IS NOT NULL AND EXCLUDED.cc_addresses::text <> '[]'
                    THEN EXCLUDED.cc_addresses
                    ELSE messages.cc_addresses
                  END,
                  reply_to = COALESCE(NULLIF(messages.reply_to::text, '[]'), EXCLUDED.reply_to::text)::jsonb,
                  in_reply_to = COALESCE(messages.in_reply_to, EXCLUDED.in_reply_to),
                  snippet = CASE WHEN EXCLUDED.snippet != '' THEN EXCLUDED.snippet
                                 ELSE messages.snippet END,
                  is_read = CASE
                    WHEN messages.read_changed_at IS NOT NULL
                         AND NOW() - messages.read_changed_at < interval '30 seconds'
                    THEN messages.is_read
                    ELSE EXCLUDED.is_read
                  END,
                  is_starred = CASE
                    WHEN messages.star_changed_at IS NOT NULL
                         AND NOW() - messages.star_changed_at < interval '30 seconds'
                    THEN messages.is_starred
                    ELSE EXCLUDED.is_starred
                  END,
                  flags = $17,
                  body_html = COALESCE(messages.body_html, EXCLUDED.body_html),
                  body_text = COALESCE(messages.body_text, EXCLUDED.body_text),
                  attachments = COALESCE(messages.attachments::text, EXCLUDED.attachments::text)::jsonb,
                  thread_references = COALESCE(messages.thread_references, EXCLUDED.thread_references),
                  -- #378: heal a row that was self-rooted (thread_id = its own Message-ID, e.g. a
                  -- sent copy orphaned by an older upsert) by adopting the real conversation root
                  -- the sync just computed. Genuine thread roots keep their value (EXCLUDED equals it).
                  thread_id = CASE
                    WHEN messages.thread_id = messages.message_id
                         AND EXCLUDED.thread_id IS NOT NULL
                         AND EXCLUDED.thread_id <> messages.message_id
                    THEN EXCLUDED.thread_id
                    ELSE COALESCE(messages.thread_id, EXCLUDED.thread_id)
                  END,
                  is_bulk = COALESCE(messages.is_bulk, EXCLUDED.is_bulk),
                  category = COALESCE(messages.category, EXCLUDED.category),
                  list_unsubscribe = COALESCE(messages.list_unsubscribe, EXCLUDED.list_unsubscribe),
                  list_unsubscribe_post = COALESCE(messages.list_unsubscribe_post, EXCLUDED.list_unsubscribe_post),
                  delivery_addresses = COALESCE(messages.delivery_addresses, EXCLUDED.delivery_addresses),
                  sender_name = COALESCE(EXCLUDED.sender_name, messages.sender_name),
                  sender_email = COALESCE(EXCLUDED.sender_email, messages.sender_email),
                  forwarded_from_name = COALESCE(EXCLUDED.forwarded_from_name, messages.forwarded_from_name),
                  forwarded_from_email = COALESCE(EXCLUDED.forwarded_from_email, messages.forwarded_from_email),
                  forwarded_via = COALESCE(EXCLUDED.forwarded_via, messages.forwarded_via)
              RETURNING id, (xmax = 0) as is_new
            `, [
              account.id, parsed.uid, folder,
              msgId, sanitizeStr(parsed.subject),
              sanitizeStr(parsed.fromName), sanitizeStr(parsed.fromEmail),
              JSON.stringify(parsed.to), JSON.stringify(parsed.cc),
              JSON.stringify(parsed.replyTo || []), inReplyTo,
              safeDate(parsed.date), sanitizeStr(parsed.snippet),
              parsed.isRead, parsed.isStarred,
              parsed.hasAttachments, JSON.stringify(parsed.flags),
              sanitizeStr(safeHtml), sanitizeStr(text), JSON.stringify(atts || []),
              refs, threadId, parsed.isBulk ?? null, msgCategory,
              sanitizeStr(decodeMimeWords(parsed.parsedHeaders?.['list-unsubscribe'] ?? null)),
              sanitizeStr(decodeMimeWords(parsed.parsedHeaders?.['list-unsubscribe-post'] ?? null)),
              JSON.stringify(parsed.deliveryAddresses || []),
              sanitizeStr(parsed.senderName), sanitizeStr(parsed.senderEmail),
              sanitizeStr(parsed.forwardedFromName), sanitizeStr(parsed.forwardedFromEmail), sanitizeStr(parsed.forwardedVia),
              providerProfile(account).labelStore ? parsed.providerMsgid || null : null,
            ]);
            // A message a move dropped the row of, filed again here: it gets back what MailFlow
            // knew about it and is not new mail, as a move with a known uid is not
            // (services/movedRowCarry.js).
            const carried = result.rows[0]?.is_new && hasCarries()
              ? takeCarry(account.id, folder, msgId, parsed.date) : null;
            if (carried) {
              insertedCount++;
              const update = carryUpdate(result.rows[0].id, carried);
              if (update) await query(update.text, update.params);
              // A row moved before its spam check finished still gets one.
              if (carried.spam_analyzed_at == null) this.maybeClassifyNewMessage(account, result.rows[0].id, parsed);
            } else if (result.rows[0]?.is_new) {
              insertedCount++;
              // Inbox-ingest candidate: any newly-inserted INBOX row, read OR unread (read state
              // is not a gate here — the plugin decides). The unread-only push below still drives
              // notifications. Gated on wantsInboxIngest so a mailbox with no ingest plugin builds
              // nothing extra.
              if (wantsInboxIngest) {
                newInboxIds.push(result.rows[0].id);
              }
              if (!parsed.isRead) {
                newMessages.push({ ...parsed, id: result.rows[0].id, accountId: account.id, folder });
              }
              this.maybeClassifyNewMessage(account, result.rows[0].id, parsed);
            }
            // Propagate resolved thread_id to any earlier messages that used this
            // message as a provisional thread root (out-of-order delivery / sync).
            //
            // Deliberately NO is_deleted filter: soft-deleted rows are still threading
            // inputs — computeThreadId's header-chain lookup reads thread_id from ANY
            // row, so a deleted row left holding a stale provisional root would hand
            // that stale id to the next reply referencing it and split the thread.
            // Served by idx_messages_account_thread, which is NON-partial for exactly
            // this reason; with only the old partial index this was a full table scan
            // per processed reply (#495).
            if (threadId && threadId !== msgId) {
              await query(
                `UPDATE messages SET thread_id = $1
                 WHERE account_id = $2 AND thread_id = $3 AND message_id != $3`,
                [threadId, account.id, msgId]
              );
            }
          } catch (parseErr) {
            console.error('Message sync parse error:', parseErr.message);
          }
        };

        // Fetch strategy. The UID-watermark phase below catches new mail only when the local
        // cache already has a UID; maxKnownUid=0 skips it entirely. In a nonempty server mailbox,
        // planModseqSync therefore treats that empty cache as incomplete and forces the bounded
        // metadata-capable full scan through fetchQuery/processMsg, regardless of the modseq.
        const plan = planModseqSync({
          storedModseq,
          serverModseq,
          uidValidityChanged,
          maxKnownUid,
          serverExists: mailbox.exists,
        });

        // ── New-mail phase — UID-watermark safety net for a populated local cache. Fetches only
        // UIDs above the highest we already have. When no local UID exists, the full plan above
        // owns metadata ingestion instead.
        //
        // The filter guards the RFC 3501 `n:*` quirk, same as the staleness probe: when n
        // exceeds the highest UID, the server returns that highest message anyway, so without
        // it the newest message of every folder came back on every tick and its upsert wrote a
        // real new row version each time (#495 follow-up: the reporter measured it as the
        // entire 0.10 updates/s residue left after the beta, one rewrite per folder per tick,
        // Gmail and Outlook alike). A skipped uid at or below the watermark that is somehow
        // NOT cached is a hole below the watermark, which is backfill's and the integrity
        // pass's job by this phase's own contract, never this fetch's.
        if (maxKnownUid > 0) {
          try {
            for await (const msg of client.fetch(`${maxKnownUid + 1}:*`, fetchQuery, { uid: true })) {
              if (msg.uid <= maxKnownUid) continue;
              await processMsg(msg);
            }
          } catch (err) {
            if (!extractImapError(err).toLowerCase().includes('invalid messageset')) throw err;
            // UID range became stale due to concurrent expunge between SELECT and FETCH.
            // Non-fatal — next sync will catch up.
            console.warn(`New-mail sync skipped for ${logAccount(account)}/${folder}: stale UID range after concurrent expunge`);
          }
        }

        // ── Flag/metadata-change scan — the expensive part, gated by modseq. Covers changes to
        // EXISTING messages (read/star on another device), which the UID phase above cannot see.
        // Bounded by FLAG_SCAN_TIMEOUT_MS: if a throttled connection makes it crawl, we DEFER it
        // (flagScanComplete=false) and skip advancing the watermark, so it retries next tick with
        // nothing lost — rather than burning the whole-sync budget and forcing a reconnect.
        let flagScanComplete = true;
        if (plan === 'delta') {
          // Flag-only scan. The only thing that changes on an EXISTING message is its flags
          // (read/star) — new mail is the UID phase's job — so fetch just uid+flags and
          // bulk-apply. changedSince keeps it to what changed, over the whole mailbox; on a
          // server that ignores changedSince (iCloud) it covers a recent UID window instead,
          // which with uid+flags is one cheap fetch + one bulk UPDATE. See flagScanLowUid.
          const deltaLow = flagScanLowUid(account, maxKnownUid);
          const scanExists = Number(client.mailbox?.exists) || 0;
          const deltaStartedAt = Date.now();
          const flagsToUpdate = [];
          try {
            const scan = (async () => {
              for await (const msg of client.fetch(`${deltaLow}:*`, { uid: true, flags: true }, { uid: true, changedSince: BigInt(storedModseq) })) {
                flagsToUpdate.push({ uid: msg.uid, isRead: msg.flags.has('\\Seen'), isStarred: msg.flags.has('\\Flagged') });
              }
            })();
            // If the timeout wins the race, the fetch keeps running until it finishes or the
            // connection is closed under it — swallow that late rejection so it isn't an
            // unhandled rejection.
            scan.catch(() => {});
            const outcome = await Promise.race([
              scan,
              new Promise(res => setTimeout(() => res(FLAG_SCAN_TIMED_OUT), FLAG_SCAN_TIMEOUT_MS)),
            ]);
            if (outcome === FLAG_SCAN_TIMED_OUT) {
              noteChangedSinceScan(account, { lowUid: deltaLow, exists: scanExists, timedOut: true });
              flagScanComplete = false;
              console.warn(`Delta flag scan deferred for ${logAccount(account)}/${folder}: over ${FLAG_SCAN_TIMEOUT_MS}ms (provider throttling) — retrying next tick`);
            }
          } catch (err) {
            if (!extractImapError(err).toLowerCase().includes('invalid messageset')) throw err;
            // Range became stale mid-scan — defer the watermark so the next sync retries.
            flagScanComplete = false;
            console.warn(`Delta flag scan skipped for ${logAccount(account)}/${folder}: stale range after concurrent expunge`);
          }
          // Apply ONLY on a complete scan: a deferred scan's list is still being mutated by the
          // abandoned background fetch (reading it would race) and its watermark isn't advanced,
          // so the next tick redoes it. A flag change has no new_messages event of its own, so a
          // flags_synced nudge lets a read-elsewhere reflect live instead of staying stale.
          if (flagScanComplete) {
            noteChangedSinceScan(account, { lowUid: deltaLow, returned: flagsToUpdate.length, exists: scanExists });
            const changed = await this._applyFlagUpdates(account, folder, flagsToUpdate);
            logger.debug(`Delta flag scan OK for ${logAccount(account)}/${folder}: ${flagsToUpdate.length} fetched, ${changed} changed in ${Date.now() - deltaStartedAt}ms (uid>=${deltaLow}), modseq ${storedModseq}->${serverModseq}`);
            if (changed > 0) {
              this.broadcast({ type: 'flags_synced', accountId: account.id }, account.user_id);
              // Externally-changed flags on a GTD-designated folder's rows now flow through this new
              // delta path (per-folder flag deltas). A read/star flip on a label-folder OR INBOX copy
              // is GTD-relevant, so refresh GTD section data like the other mutation paths rather than waiting
              // for the next tick. Gated: inert for non-GTD accounts. See emitSectionsChanged.
              await emitSectionsChanged(this.pluginFacade, account, changed);
            }
          }
        } else if (plan === 'full') {
          // A missing/invalid modseq baseline or an incomplete local cache requires a recent
          // sequence scan. Re-read exists from the live connection — ImapFlow may have
          // decremented it if an EXPUNGE arrived during the UID phase, making a range captured
          // at SELECT time stale. On a CONDSTORE server the watermark is seeded below so
          // subsequent syncs go delta; a server WITHOUT CONDSTORE lands here on EVERY tick,
          // permanently, which is why the scan is split (#495). Bounded to the most recent
          // `limit` messages — older un-cached messages in a large folder are backfill's job,
          // not this scan's; backfill runs on connect/reconnect/reindex and its
          // dbCount-vs-serverTotal check re-detects the gap.
          const liveExists = client.mailbox?.exists ?? 0;
          const phase2Range = liveExists > limit
            ? `${liveExists - limit + 1}:${liveExists}` : '1:*';
          try {
            const scan = (async () => {
              // On a UIDVALIDITY change every cached (account, folder, uid) identity is
              // void, and with an EMPTY cache (maxKnownUid 0: first sync, or the purge that
              // change just ran) there is nothing to partition — in both cases the split
              // below would only add a round trip, so everything takes the full-metadata
              // path directly.
              if (uidValidityChanged || maxKnownUid === 0) {
                const first = liveExists > limit ? liveExists - limit + 1 : 1;
                const expected = Array.from({ length: Math.max(0, liveExists - first + 1) }, (_, i) => first + i);
                for await (const msg of fetchBySequence(client, phase2Range, fetchQuery, expected)) {
                  await processMsg(msg);
                }
                return;
              }
              // Split the range by whether the UID is already cached (#495). This branch used
              // to run the full-metadata fetch and the unconditional upsert for all `limit`
              // messages every time — which for a CONDSTORE-less server (Outlook, Exmail)
              // meant re-downloading and rewriting the newest 20-100 rows every tick forever:
              // measured by the reporter at ~3 row rewrites and 5.4 WAL fsyncs per second on
              // an idle instance, plus one full-table thread-propagation scan per reply. A
              // cheap uid+flags pass answers both questions at once: cached rows get their
              // flags bulk-applied through the same path the delta branch uses (writes only
              // rows whose flags actually changed, honors the 30s local-wins window), and
              // only genuinely unknown UIDs pay the full fetch and upsert. Metadata repairs
              // for cached rows (subject healing, #378 thread re-rooting) no longer re-run
              // each tick — which is parity with what delta-path providers already get; a
              // manual reindex still re-upserts everything.
              const seen = [];
              for await (const msg of client.fetch(phase2Range, { uid: true, flags: true })) {
                seen.push({ uid: msg.uid, isRead: msg.flags.has('\\Seen'), isStarred: msg.flags.has('\\Flagged') });
              }
              if (seen.length === 0) return;
              const { rows: cachedRows } = await query(
                'SELECT uid FROM messages WHERE account_id = $1 AND folder = $2 AND uid = ANY($3::bigint[])',
                [account.id, folder, seen.map(s => s.uid)]
              );
              const cachedUids = new Set(cachedRows.map(r => Number(r.uid)));
              const missing = seen.filter(s => !cachedUids.has(s.uid)).map(s => s.uid);
              if (missing.length > 0) {
                for await (const msg of fetchBackfillBatch(client, missing, fetchQuery)) {
                  await processMsg(msg);
                }
              }
              const flagsToUpdate = seen.filter(s => cachedUids.has(s.uid));
              const changed = await this._applyFlagUpdates(account, folder, flagsToUpdate);
              if (changed > 0) {
                // The old per-message upserts surfaced external flag flips via the row
                // rewrite; now that unchanged rows are left alone, nudge readers the way
                // the delta branch does.
                this.broadcast({ type: 'flags_synced', accountId: account.id }, account.user_id);
                await emitSectionsChanged(this.pluginFacade, account, changed);
              }
            })();
            scan.catch(() => {}); // see the delta branch — swallow a post-timeout late rejection
            const outcome = await Promise.race([
              scan,
              new Promise(res => setTimeout(() => res(FLAG_SCAN_TIMED_OUT), FLAG_SCAN_TIMEOUT_MS)),
            ]);
            if (outcome === FLAG_SCAN_TIMED_OUT) {
              flagScanComplete = false;
              console.warn(`Sequence flag scan deferred for ${logAccount(account)}/${folder}: over ${FLAG_SCAN_TIMEOUT_MS}ms (provider throttling) — retrying next tick`);
            }
          } catch (err) {
            if (!extractImapError(err).toLowerCase().includes('invalid messageset')) throw err;
            // Sequence range became stale mid-scan — defer the watermark; next sync retries.
            flagScanComplete = false;
            console.warn(`Message sync sequence scan skipped for ${logAccount(account)}/${folder}: stale sequence range after concurrent expunge`);
          }
        }
        // plan === 'unchanged': modseq confirms no flag/new changes so the flag scan is skipped;
        // the UID new-mail phase above still ran as the safety net.

        // Advance the CONDSTORE watermark ONLY after a COMPLETE flag scan (not deferred by the
        // timeout, not aborted mid-range), storing the value read at SELECT time (M). Mail arriving
        // mid-scan has modseq > M and is re-caught next tick — over-fetching is harmless, but
        // advancing past an incomplete scan would drop those flag changes. Skipped when nothing
        // changed (already equal) and on a UIDVALIDITY reset (reseed from the new epoch instead).
        if (serverModseq != null && !uidValidityChanged && plan !== 'unchanged' && flagScanComplete) {
          await query(
            'UPDATE folders SET highest_modseq = $1 WHERE account_id = $2 AND path = $3',
            [serverModseq.toString(), account.id, folder]
          );
        }

        if (newMessages.length > 0) {
          // mutedIds: messages that had a mark_read rule applied and stayed in INBOX.
          // Push and client-side sound/toast are skipped for these so mark_read rules
          // don't still alert the user about mail they chose to auto-silence.
          let mutedIds = new Set();
          // Mail a "Notify me" rule filed out of the Inbox (#588), alerted for like inbox mail.
          let notifyMessages = [];
          // Mail that was already in the folder when MailFlow first looked (see notifyFromUid).
          // Decided by id before the rules run, since a rule that moves a message gives it
          // another folder's UID.
          const alreadyThere = new Set(notifyFromUid
            ? newMessages.filter(m => Number(m.uid) < notifyFromUid).map(m => m.id)
            : []);
          if (folder === 'INBOX') {
            // Snapshot the unread candidates before the block-list / rules run, so the ingest
            // re-eval below can exclude any they move out of INBOX. Only needed with an ingest plugin.
            const unreadBeforeRules = wantsInboxIngest ? newMessages.map(m => m.id) : null;
            try {
              newMessages = await applyBlockList(newMessages, account, this);
            } catch (err) {
              console.error('blockList error:', err.message);
            }
            try {
              const rulesResult = await applyInboxRules(newMessages, account, this);
              newMessages = rulesResult.remaining;
              mutedIds = rulesResult.mutedIds;
              notifyMessages = rulesResult.notifyMessages || [];
            } catch (err) {
              console.error('inboxRules error:', err.message);
            }
            // Any unread candidate no longer in `newMessages` was moved out of / deleted from
            // INBOX by the block-list or a rule. Only genuinely-DELETED ones are excluded from
            // the ingest re-eval: a rule that merely MOVED an inbound message (its row still lives,
            // in another folder) must still let the plugin re-evaluate the thread. Distinguish the
            // two by a single is_deleted probe over
            // the removed ids — a moved row survives (is_deleted = false), a deleted one does not.
            if (unreadBeforeRules) {
              const survivingIds = new Set(newMessages.map(m => m.id));
              const removedIds = unreadBeforeRules.filter(id => !survivingIds.has(id));
              if (removedIds.length) {
                const alive = await query(
                  'SELECT id FROM messages WHERE id = ANY($1::uuid[]) AND is_deleted = false',
                  [removedIds]
                );
                const aliveIds = new Set(alive.rows.map(r => r.id));
                for (const id of removedIds) {
                  if (!aliveIds.has(id)) ingestDeletedIds.add(id);
                }
              }
            }
          }
          // alertMessages: remaining messages not silenced by a mark_read rule, and mail a "Notify
          // me" rule filed elsewhere. A push for one of those opens it by id, in its new folder.
          // notifications_enabled is read fresh here, not from the sync's account object: an IDLE
          // connection captures that object at connect time, and a per-account notifications toggle
          // must take effect without forcing a reconnect (reconnects churn the IMAP connection and
          // some providers throttle them). Only for new INBOX mail — where the alerts live — so
          // other folder syncs and quiet syncs add no query.
          const notificationsEnabled = (folder === 'INBOX' && newMessages.length > 0)
            ? await this._notificationsEnabled(account.id)
            : true;
          const alerts = newMailAlerts({ remaining: newMessages, mutedIds, notifyMessages, notificationsEnabled });
          const { send } = alerts;
          const alertMessages = alreadyThere.size ? alerts.alertMessages.filter(m => !alreadyThere.has(m.id)) : alerts.alertMessages;
          const alertCount = alertMessages.length;
          if (send) this.broadcast({
            type: 'new_messages', accountId: account.id,
            folder, messages: newMessages.slice(-5), count: newMessages.length,
            alertMessages: alertMessages.slice(-5), alertCount,
          }, account.user_id);
          if (newMessages.length > 0) broadcastedNewMessages = true;
          // Notifications — INBOX only, alert-eligible messages only. Non-inbox folder syncs
          // (Archive, Spam, on-demand) can surface old or filtered messages; sending push
          // for them or for mark_read-silenced messages would be misleading.
          // Fire-and-forget: push errors are non-fatal.
          if (folder === 'INBOX' && alertMessages.length > 0) {
            notifyNewMail({ userId: account.user_id, accountName: account.name, alertMessages, alertCount });
          }
          // Pre-warm the body cache for newly arrived messages so clicking one
          // immediately after receipt doesn't require a live IMAP fetch.
          // Only do this for small batches (periodic new mail, not initial bulk sync),
          // and let provider profiles cap or disable the work when BODY[] is sensitive.
          const prefetchProfile = providerProfile(account);
          if (newMessages.length <= 5 && prefetchProfile.prefetchNewBodies !== false) {
            const warmLimit = Math.max(1, Number(prefetchProfile.prefetchNewBodiesLimit) || newMessages.length);
            const msgsToCache = newMessages.slice(-warmLimit);
            setImmediate(() => {
              this.prefetchNewMessageBodies(account, msgsToCache)
                .catch(err => console.warn(`Body prefetch error for ${logAccount(account)}:`, err.message));
            });
          }

          // Auto-learn senders from new inbound mail (fire-and-forget).
          // Only runs for INBOX; skips bulk and robot senders.
          if (folder === 'INBOX') {
            const inboundSenders = newMessages.filter(m =>
              m.fromEmail &&
              (m.isBulk !== true) &&
              !/^(noreply|no-reply|donotreply|mailer-daemon|notifications?|bounce[^@]*)@/i.test(m.fromEmail)
            );
            if (inboundSenders.length) {
              setImmediate(() => {
                this.upsertAutoContacts(account.user_id, inboundSenders)
                  .catch(err => console.warn(`Auto-contact error for ${logAccount(account)}:`, err.message));
              });
            }
          }
        }

        // Inbox-ingest: hand the newly-arrived INBOX rows to any active ingest plugin so it can
        // re-evaluate the affected threads, independent of the unread notification path above —
        // an inbound reply that arrived already \Seen (read on another device) never enters
        // `newMessages`, so the plugin sees it via the read-inclusive candidate set. Runs even
        // when `newMessages` is empty (all arrivals were already read). `ingestDeletedIds` lets
        // the plugin drop rows the block-list / rules deleted. The hook swallows per-plugin
        // errors, so a plugin can never break the sync batch. Only fires when there is something
        // to hand off and an ingest plugin is active (wantsInboxIngest).
        if (wantsInboxIngest && newInboxIds.length > 0) {
          await pluginRegistry.runHook('inboxIngest', {
            mgr: this.pluginFacade, account, newInboxIds, deletedIds: ingestDeletedIds,
          });
        }
        // Reconcile the cached unread badge from actual rows now that this pass's inserts, flag
        // updates, and any INBOX rule/block-list moves have all landed. The provisional
        // unread_count written before the fetch (the folders upsert above) predates them, so
        // without this an on-demand folder (e.g. Junk/Spam, which has no follow-up tick) keeps
        // showing the pre-sync count until it is opened again. Mirrors the recompute that backfill
        // and reconcileDeletes already run. These columns describe only the local cache.
        await query(
          `UPDATE folders
           SET total_count = (SELECT COUNT(*) FROM messages m WHERE m.account_id = $1 AND m.folder = $2 AND NOT m.is_deleted),
               unread_count = (SELECT COUNT(*) FILTER (WHERE m.is_read = false)
                               FROM messages m WHERE m.account_id = $1 AND m.folder = $2)
           WHERE account_id = $1 AND path = $2`,
          [account.id, folder]
        );
        // A draft saved in another client arrives already read (\Seen), so it never enters
        // `newMessages` and no new_messages goes out for it. The Inbox's reply-draft markers are
        // worked out from synced rows (routes/draft.js), so say when a Drafts folder gained rows.
        if (insertedCount > 0 && folder !== 'INBOX') await noteDraftsChanged(this, account, folder);
        await stampLastSync(account.id);
        return { insertedCount, broadcastedNewMessages };
      } finally {
        lock.release();
      }
    } catch (err) {
      console.error(`Message sync error for ${logAccount(account)}/${folder}:`, extractImapError(err));
      throw err;
    }
  }

  // Backfill uses its own dedicated connection — never touches the sync connection or pool.
  //
  // Design:
  //   1. SEARCH ALL → get every UID on the server in one command (stable; UIDs don't change
  //      when messages are deleted, unlike sequence numbers which shift).
  //   2. SELECT uid FROM messages → get UIDs we already have in DB.
  //   3. Diff → fetch only truly missing UIDs, newest-first so recent mail is available
  //      quickly even on a fresh account with tens of thousands of messages.
  //   4. For non-Gmail providers also store body_html/body_text during backfill so
  //      clicking an old email never needs a live IMAP round-trip.
  async backfillMessages(account, folder = 'INBOX') {
    const backfillKey = `${account.id}:${folder}`;
    if (this.backfillRunning.has(backfillKey)) return;
    // Backfill opens its own login per run, so it honors the secondary backoff like the
    // other background consumers. Without this, backfillAllFolders walked every folder
    // while the provider was refusing, one doomed LOGIN each (#474: eight folders, eight
    // refusals inside a minute on a provider whose ceiling was already the problem). The
    // skipped folder is picked up by the next scheduled backfill once the backoff clears.
    const blocked = this._secondaryConnectBlocked(account.id);
    if (blocked) {
      logger.debug(`Backfill skipped for ${logAccount(account)}/${folder}: secondary backoff ${Math.round((blocked.until - Date.now()) / 1000)}s`);
      return;
    }
    this.backfillRunning.add(backfillKey);

    // Spread into a local copy so per-run mutations (e.g. batchSize reduction on rate-limit)
    // don't permanently modify the shared PROVIDERS singleton for other accounts.
    const cfg = { ...providerProfile(account) };

    // Dedicated connection managed here — completely independent of the shared pool
    // so backfilling never blocks the user from opening emails.
    let bfClient = null;
    let batchesOnConn = 0;

    const openBfClient = async () => {
      // Always clean up any existing client before creating a new one
      if (bfClient) { try { bfClient.close(); } catch { /* already disconnected */ } bfClient = null; }
      const row = (await query('SELECT * FROM email_accounts WHERE id = $1', [account.id])).rows[0];
      // Re-check enabled here: a backfill can sit queued behind the per-host semaphore, and
      // the user may disable the account while it waits. disconnectAccount doesn't cancel a
      // queued backfill, so without this a disabled account would still get a fresh connection.
      if (!row || !row.enabled) throw new Error('Account deleted or disabled');
      const fresh = await ensureFreshToken(row);
      const { resolved, policy } = await resolveAccountHost(fresh);
      // if this throws, bfClient stays null (helper closes its own failed socket, #382 IPv4 fallback)
      const newClient = await connectImapClient(fresh, resolved, { policy }, 30000, 'Backfill connect');
      bfClient = newClient;
      batchesOnConn = 0;
    };

    try {
      // Always diff authoritative UID membership. Cached count equality cannot prove completeness.
      console.log(`Starting backfill for ${logAccount(account)}/${folder} (batch=${cfg.batchSize}, delay=${cfg.batchDelay}ms, fetchBody=${cfg.fetchBody})`);
      await openBfClient();

      // Step 1 — ask the server for every UID in the mailbox.
      // UID SEARCH ALL is a single lightweight command that returns a flat list of
      // integers — no message data transferred, even for 50 000-message mailboxes.
      let serverUids;
      // Captured inside the mailbox lock below: bfClient.mailbox is cleared once the lock
      // is released, and the ghost filter further down must match on the validity in force
      // when the UID set was read, not on whatever the client happens to hold later.
      let bfUidValidity = null;
      {
        const lock = await bfClient.getMailboxLock(folder);
        try {
          const totalExists = bfClient.mailbox?.exists || 0;
          if (totalExists === 0) {
            logger.debug(`Backfill ${logAccount(account)}: mailbox empty`);
            await query(
              'UPDATE folders SET total_count = 0, unread_count = 0 WHERE account_id = $1 AND path = $2',
              [account.id, folder]
            ).catch(() => {});
            return;
          }
          serverUids = await bfClient.search({ all: true }, { uid: true });

          // UIDVALIDITY check — if this backfill connection sees a different epoch than
          // what is stored, purge stale rows so the diff below re-fetches everything.
          const currentValidity = bfClient.mailbox?.uidValidity ? Number(bfClient.mailbox.uidValidity) : null;
          bfUidValidity = currentValidity;
          if (currentValidity) {
            const foldRow = await query(
              'SELECT uid_validity FROM folders WHERE account_id = $1 AND path = $2',
              [account.id, folder]
            );
            const storedValidity = foldRow.rows[0]?.uid_validity ? Number(foldRow.rows[0].uid_validity) : null;
            if (storedValidity !== null && storedValidity !== currentValidity) {
              console.warn(`Backfill: UIDVALIDITY changed for ${logAccount(account)}/${folder}: ${storedValidity} → ${currentValidity}. Purging stale messages.`);
              const purged = await purgeFolderMessageRows(account, folder);
              // Same GTD section-data staleness gap as the syncMessages purge path.
              await emitSectionsChanged(this.pluginFacade, account, purged.rowCount);
            }
            // Always keep stored validity current
            await query(
              'UPDATE folders SET uid_validity = $1 WHERE account_id = $2 AND path = $3',
              [currentValidity, account.id, folder]
            );
          }
        } finally {
          lock.release();
        }
      }

      const serverTotal = serverUids.length;

      // Progress is measured locally, but only the UID-set diff below proves membership.
      const dbSummaryResult = await query(
        'SELECT COUNT(*) as count, COALESCE(MAX(uid), 0) as max_uid FROM messages WHERE account_id = $1 AND folder = $2 AND is_deleted = false',
        [account.id, folder]
      );
      const dbCount = parseInt(dbSummaryResult.rows[0].count);

      // Step 2 — load UIDs we already have so we can diff precisely.
      // Even for 47 000 messages this query is fast (uid is indexed) and the
      // resulting Set uses ~4 MB of memory at most.
      // IMPORTANT: node-postgres returns BIGINT columns as strings, but ImapFlow
      // returns UIDs as JavaScript numbers. Convert to Number so the Set.has()
      // comparison works correctly. IMAP UIDs are 32-bit unsigned integers so
      // they are always within JavaScript's safe integer range (< 2^53).
      const existingRows = await query(
        'SELECT uid FROM messages WHERE account_id = $1 AND folder = $2',
        [account.id, folder]
      );
      const existingUids = new Set(existingRows.rows.map(r => Number(r.uid)));

      // Step 3 — compute missing UIDs, newest-first so recent mail is accessible fast.
      // Same non-array contract as the other search sites. Abandon this pass rather than
      // treating it as an empty mailbox: an empty list reads as "nothing is missing", which
      // would silently skip the backfill and write a 0 total_count over a folder that is not
      // actually empty. The next scheduled backfill retries.
      if (!Array.isArray(serverUids)) {
        console.warn(`Backfill ${logAccount(account)}/${folder}: UID SEARCH returned ${serverUids} — skipping this pass`);
        return;
      }

      // UIDs the server has repeatedly refused to hand over are excluded here as well as in
      // the integrity check. The integrity check stops SCHEDULING a backfill for them, but a
      // backfill reached any other way (connect, reindex, folder walk) would still ask for
      // them every pass, climbing their attempt count and spending real FETCH load on
      // messages the server will not produce. Observed on a production iCloud account.
      // Only suppress when the validity is known. suppressedUids returns nothing for a null
      // epoch, so this is belt-and-braces rather than load-bearing, and it keeps the reason
      // next to the call: a suppression that cannot be scoped to a generation would, after a
      // renumbering, hide a real message that reused a ghost's UID number.
      const ghosts = bfUidValidity == null
        ? new Set()
        : await suppressedUids(account.id, folder, bfUidValidity);
      const missingUids = serverUids
        .filter(uid => !existingUids.has(uid) && !ghosts.has(Number(uid)))
        .sort((a, b) => b - a);

      if (missingUids.length === 0) {
        console.log(`Backfill ${logAccount(account)}: no missing UIDs (${dbCount} in DB vs ${serverTotal} on server — within tolerance)`);
        // Still reconcile folder counts — they may be stale if a previous backfill was interrupted.
        await recountFolderRows(account.id, folder).catch(() => {});
        return;
      }

      console.log(`Backfill ${logAccount(account)}: ${missingUids.length} missing of ${serverTotal} (${dbCount} already in DB)`);
      this.broadcast({
        type: 'backfill_progress', accountId: account.id,
        synced: dbCount, total: serverTotal,
      }, account.user_id);

      // Step 4 — fetch missing UIDs in batches using UID FETCH (stable, regardless of
      // concurrent deletions).  For non-Gmail providers also fetch and cache the full
      // message body so opening old emails doesn't need a live IMAP connection.
      // For Gmail (cfg.fetchBody=false): skip ALL body parts to avoid IMAP throttling.
      // Messages still appear in the list via envelope metadata; bodies load on-demand.
      const bodyParts = cfg.fetchBody ? BODY_PREFETCH_PARTS : [];
      let consecutiveErrors = 0;
      let reconnectFailures = 0;
      // Single UIDs given up on in a row (see the batch error handling below).
      let skippedInRow = 0;
      const fullBatchSize = cfg.batchSize;
      let i = 0;
      // Count rows this backfill actually wrote (UID upserts) so GTD section data can be
      // refreshed once at completion when the account is gtd_enabled — the tick's fingerprint
      // can't see rows backfill already wrote (before==after). See emitSectionsChanged.
      let backfilledRows = 0;

      while (i < missingUids.length) {
        // Stop immediately if the account was deleted or disabled while backfilling
        const accountCheck = await query('SELECT id FROM email_accounts WHERE id = $1 AND enabled', [account.id]);
        if (!accountCheck.rows.length) {
          console.log(`Backfill stopping — account ${logAccount(account)} was deleted or disabled`);
          return;
        }

        // Periodically reconnect to keep connections fresh and pick up refreshed OAuth tokens
        if (batchesOnConn >= cfg.batchesPerConn) {
          try { await openBfClient(); reconnectFailures = 0; }
          catch (reconnErr) {
            // Three in a row ends the run. A rejected login (changed password, revoked OAuth
            // grant) does not recover inside this loop, and each retry holds this folder's
            // guard and a per-host background slot. The outer catch arms the backoff when it
            // recognises a refusal or a rejected login, and the folder status check finds the
            // gap again once logins work.
            if (++reconnectFailures >= 3) throw reconnErr;
            console.error(`Backfill reconnect failed for ${logAccount(account)}:`, extractImapError(reconnErr));
            await new Promise(r => setTimeout(r, cfg.errorDelay));
            continue; // retry same batch after delay
          }
        }

        const batch = missingUids.slice(i, i + cfg.batchSize);

        // Declared outside the lock block: the bookkeeping below runs after the lock is
        // released and needs to know what the server returned.
        const receivedUids = new Set();
        try {
          const lock = await bfClient.getMailboxLock(folder);
          try {
            // Third arg { uid: true } issues UID FETCH instead of sequence FETCH.
            // bodyParts omitted for Gmail (empty array) — metadata only, no throttling.
            const bfQuery = {
              uid: true, flags: true, envelope: true,
              bodyStructure: true, size: true,
              internalDate: true,
              headers: true,
            };
            if (bodyParts.length > 0) bfQuery.bodyParts = bodyParts;

            // Track what the server actually returned. fetchBackfillBatch has already
            // retried anything omitted from the first FETCH with minimal metadata, so a UID
            // still absent here is one the server will not produce.
            for await (const msg of fetchBackfillBatch(bfClient, batch, bfQuery)) {
              receivedUids.add(Number(msg.uid));
              try {
                const parsed = await parseMessage(msg);
                enrichParsedMetadata(parsed, {
                  accountEmail: account.email_address,
                  accountName: account.name,
                  senderName: account.sender_name,
                  folderPath: folder,
                  sentFolderPath: account.folder_mappings?.sent,
                });
                if (!parsed.uid) {
                  console.warn(`Backfill skipped: IMAP FETCH returned no UID for ${account.email}/${folder}`);
                  continue;
                }
                let safeHtml = null, bodyText = null, atts = attachmentsFromStructure(msg);

                // A deferred body is fetched when the message is opened (extractBodyFromMsg).
                const body = cfg.fetchBody ? extractBodyFromMsg(msg) : null;
                if (body && !body.deferred) {
                  safeHtml = body.html ? sanitizeEmail(body.html) : null;
                  bodyText = body.text;
                  atts = body.attachments;
                }

                const bfMsgId    = sanitizeStr(parsed.messageId);
                const bfReplyTo  = sanitizeStr(parsed.inReplyTo);
                const bfRefs     = sanitizeStr(parsed.references);
                const bfThreadId = await computeThreadId(account.id, bfMsgId, bfReplyTo, bfRefs, sanitizeStr(parsed.subject),
                  { fromEmail: parsed.fromEmail, to: parsed.to, cc: parsed.cc, own: account.email_address,
                    isBulk: parsed.isBulk });

                let bfCategory = null;
                if (account.categorization_enabled || await getGlobalCategorizationEnabled(account.user_id)) {
                  try {
                    const socialDomains = await loadSocialDomains(account.user_id);
                    bfCategory = classifyMessage(parsed.parsedHeaders, parsed.fromEmail, socialDomains);
                    if (bfCategory === 'primary') bfCategory = null;
                  } catch { /* non-fatal */ }
                }

                const bfInsert = await query(`
                  INSERT INTO messages (
                    account_id, uid, folder, message_id, subject,
                    from_name, from_email, to_addresses, cc_addresses,
                    reply_to, in_reply_to,
                    date, snippet, is_read, is_starred, has_attachments, flags,
                    body_html, body_text, attachments,
                    thread_references, thread_id, is_bulk, category,
                    list_unsubscribe, list_unsubscribe_post, delivery_addresses,
                    sender_name, sender_email,
                    forwarded_from_name, forwarded_from_email, forwarded_via, provider_msgid
                  ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33)
                  ON CONFLICT (account_id, uid, folder) DO UPDATE
                  SET provider_msgid = COALESCE(EXCLUDED.provider_msgid, messages.provider_msgid),
                      subject = CASE
                        WHEN EXCLUDED.subject IS NOT NULL
                             AND EXCLUDED.subject != ''
                             AND EXCLUDED.subject != '(no subject)'
                        THEN EXCLUDED.subject
                        ELSE messages.subject
                      END,
                      from_name = COALESCE(NULLIF(EXCLUDED.from_name, ''), messages.from_name),
                      from_email = COALESCE(NULLIF(EXCLUDED.from_email, ''), messages.from_email),
                      to_addresses = CASE
                        WHEN EXCLUDED.to_addresses::text IS NOT NULL AND EXCLUDED.to_addresses::text <> '[]'
                        THEN EXCLUDED.to_addresses
                        ELSE messages.to_addresses
                      END,
                      cc_addresses = CASE
                        WHEN EXCLUDED.cc_addresses::text IS NOT NULL AND EXCLUDED.cc_addresses::text <> '[]'
                        THEN EXCLUDED.cc_addresses
                        ELSE messages.cc_addresses
                      END,
                      reply_to = COALESCE(NULLIF(messages.reply_to::text, '[]'), EXCLUDED.reply_to::text)::jsonb,
                      in_reply_to = COALESCE(messages.in_reply_to, EXCLUDED.in_reply_to),
                      snippet = CASE WHEN EXCLUDED.snippet != '' THEN EXCLUDED.snippet
                                     ELSE messages.snippet END,
                      is_read = CASE
                        WHEN messages.read_changed_at IS NOT NULL
                             AND NOW() - messages.read_changed_at < interval '30 seconds'
                        THEN messages.is_read
                        ELSE EXCLUDED.is_read
                      END,
                      is_starred = CASE
                        WHEN messages.star_changed_at IS NOT NULL
                             AND NOW() - messages.star_changed_at < interval '30 seconds'
                        THEN messages.is_starred
                        ELSE EXCLUDED.is_starred
                      END,
                      flags = EXCLUDED.flags,
                      body_html = COALESCE(messages.body_html, EXCLUDED.body_html),
                      body_text = COALESCE(messages.body_text, EXCLUDED.body_text),
                      attachments = COALESCE(messages.attachments::text, EXCLUDED.attachments::text)::jsonb,
                      thread_references = COALESCE(messages.thread_references, EXCLUDED.thread_references),
                      -- #378: heal a self-rooted (orphaned) row by adopting the real conversation root.
                      thread_id = CASE
                        WHEN messages.thread_id = messages.message_id
                             AND EXCLUDED.thread_id IS NOT NULL
                             AND EXCLUDED.thread_id <> messages.message_id
                        THEN EXCLUDED.thread_id
                        ELSE COALESCE(messages.thread_id, EXCLUDED.thread_id)
                      END,
                      is_bulk = COALESCE(messages.is_bulk, EXCLUDED.is_bulk),
                      category = COALESCE(messages.category, EXCLUDED.category),
                      list_unsubscribe = COALESCE(messages.list_unsubscribe, EXCLUDED.list_unsubscribe),
                      list_unsubscribe_post = COALESCE(messages.list_unsubscribe_post, EXCLUDED.list_unsubscribe_post),
                      delivery_addresses = COALESCE(messages.delivery_addresses, EXCLUDED.delivery_addresses),
                      sender_name = COALESCE(EXCLUDED.sender_name, messages.sender_name),
                      sender_email = COALESCE(EXCLUDED.sender_email, messages.sender_email),
                      forwarded_from_name = COALESCE(EXCLUDED.forwarded_from_name, messages.forwarded_from_name),
                      forwarded_from_email = COALESCE(EXCLUDED.forwarded_from_email, messages.forwarded_from_email),
                      forwarded_via = COALESCE(EXCLUDED.forwarded_via, messages.forwarded_via)
                  RETURNING id, (xmax = 0) as is_new
                `, [
                  account.id, parsed.uid, folder,
                  bfMsgId, sanitizeStr(parsed.subject),
                  sanitizeStr(parsed.fromName), sanitizeStr(parsed.fromEmail),
                  JSON.stringify(parsed.to), JSON.stringify(parsed.cc),
                  JSON.stringify(parsed.replyTo || []), bfReplyTo,
                  safeDate(parsed.date), sanitizeStr(parsed.snippet),
                  parsed.isRead, parsed.isStarred,
                  parsed.hasAttachments, JSON.stringify(parsed.flags),
                  sanitizeStr(safeHtml), sanitizeStr(bodyText), JSON.stringify(atts || []),
                  bfRefs, bfThreadId, parsed.isBulk ?? null, bfCategory,
                  sanitizeStr(decodeMimeWords(parsed.parsedHeaders?.['list-unsubscribe'] ?? null)),
                  sanitizeStr(decodeMimeWords(parsed.parsedHeaders?.['list-unsubscribe-post'] ?? null)),
                  JSON.stringify(parsed.deliveryAddresses || []),
                  sanitizeStr(parsed.senderName), sanitizeStr(parsed.senderEmail),
                  sanitizeStr(parsed.forwardedFromName), sanitizeStr(parsed.forwardedFromEmail), sanitizeStr(parsed.forwardedVia),
                  providerProfile(account).labelStore ? parsed.providerMsgid || null : null,
                ]);
                backfilledRows++;
                // v0.2 antispam: classify genuinely-new rows — the same hook the
                // sync path uses, so a manual reindex (or the initial population
                // of a mailbox that just enabled antispam) is classified too.
                // The backfill may not have fetched the body, in which case the
                // classifier works from the subject/flag signals it does have.
                // deferAutoMove: a reindex classifies the WHOLE mailbox at once,
                // so moving is left to normal ingest — see maybeClassifyNewMessage.
                if (bfInsert?.rows[0]?.is_new) {
                  this.maybeClassifyNewMessage(account, bfInsert.rows[0].id, parsed, { deferAutoMove: true });
                }
                // Same statement as the sync path's propagation, same constraints: no
                // is_deleted filter (deleted rows still feed computeThreadId), served by
                // the non-partial idx_messages_account_thread (#495).
                if (bfThreadId && bfThreadId !== bfMsgId) {
                  await query(
                    `UPDATE messages SET thread_id = $1
                     WHERE account_id = $2 AND thread_id = $3 AND message_id != $3`,
                    [bfThreadId, account.id, bfMsgId]
                  );
                }
              } catch (parseErr) {
                console.error('Backfill parse error:', parseErr.message);
              }
            }
          } finally {
            lock.release();
          }

          // Whatever the server refused climbs toward the write-off threshold; whatever it
          // produced has its record cleared, so a transient miss never accumulates.
          const refused = batch.filter(uid => !receivedUids.has(Number(uid))).map(Number);
          const returned = batch.filter(uid => receivedUids.has(Number(uid))).map(Number);
          try {
            if (refused.length) await noteUnfetchable(account, folder, refused, bfClient.mailbox?.uidValidity);
            if (returned.length) await clearUnfetchable(account.id, folder, returned);
          } catch (uErr) {
            // Bookkeeping must never fail a backfill that is otherwise working.
            console.warn(`Unfetchable bookkeeping failed for ${logAccount(account)}:`, uErr.message);
          }

          i += batch.length;
          batchesOnConn++;
          consecutiveErrors = 0;
          skippedInRow = 0;
          // Back toward full size after a streak of failures shrank it: a passing problem
          // (throttling, a dropped connection) must not leave the rest of the run crawling.
          if (cfg.batchSize < fullBatchSize) cfg.batchSize = Math.min(fullBatchSize, cfg.batchSize * 2);

          // Log progress every 10 batches to avoid log spam
          if (batchesOnConn % 10 === 1 || i >= missingUids.length) {
            console.log(`Backfill ${logAccount(account)}: ${i}/${missingUids.length} UID candidates processed; ${backfilledRows} messages saved`);
            this.broadcast({
              type: 'backfill_progress', accountId: account.id,
              synced: dbCount + i, total: serverTotal,
            }, account.user_id);
          }

          await new Promise(r => setTimeout(r, cfg.batchDelay));

        } catch (err) {
          consecutiveErrors++;
          const detail = extractImapError(err);
          // Discard the broken connection — openBfClient will reconnect next iteration
          if (bfClient) { try { bfClient.close(); } catch { /* already disconnected */ } bfClient = null; }
          batchesOnConn = cfg.batchesPerConn; // force reconnect

          if (consecutiveErrors >= 3 && cfg.batchSize === 1 && isServerLimitFailure(detail)) {
            // Down to one message and still failing, but because the server is limiting us
            // (throttled, a quota, a refused login): not a reason to write it off. The run ends
            // and the folder check finds the gap again later.
            throw new Error(`backfill stopped: ${detail}`, { cause: err });
          } else if (consecutiveErrors >= 3 && cfg.batchSize === 1) {
            // One message the server will not hand over: a FETCH that names it fails as a whole
            // (Gmail's "Some messages could not be FETCHed", Dovecot's SERVERBUG on a corrupt
            // one). Retrying the batch would loop forever, a login every half minute, holding
            // this folder and a background slot for the host. It counts toward the write-off
            // like a UID the server silently left out, and the run moves past it at full size.
            // Three in a row is the server refusing everything: the run ends, and the folder
            // check finds the gap again later.
            const [uid] = batch;
            let writtenOff = [];
            try { writtenOff = await noteUnfetchable(account, folder, [Number(uid)], bfUidValidity, { quiet: true }); }
            catch (uErr) { console.warn(`Unfetchable bookkeeping failed for ${logAccount(account)}:`, uErr.message); }
            const givenUp = writtenOff.length
              ? `; giving up on it after ${UNFETCHABLE_ATTEMPT_THRESHOLD} attempts, ${WRITTEN_OFF_NOTE}` : '';
            console.warn(`Backfill skipping UID ${uid} in ${logAccount(account)}/${folder}: the server refused it 3 times (${detail})${givenUp}`);
            if (++skippedInRow >= 3) throw new Error(`the server refused ${skippedInRow} messages in a row (${detail})`, { cause: err });
            i += 1;
            cfg.batchSize = fullBatchSize;
            consecutiveErrors = 0;
            await new Promise(r => setTimeout(r, cfg.batchDelay));
          } else if (consecutiveErrors >= 3) {
            // Persistent failures: halve the batch, down to the one message a failing FETCH
            // may be about, rather than skipping a whole batch (which would leave gaps). A
            // success grows it back (above).
            const oldSize = cfg.batchSize;
            cfg.batchSize = Math.max(1, Math.floor(cfg.batchSize / 2));
            console.warn(`Backfill reducing batch size for ${logAccount(account)}: ${oldSize} → ${cfg.batchSize} after 3 failures (${detail})`);
            consecutiveErrors = 0;
            await new Promise(r => setTimeout(r, cfg.batchDelay));
          } else {
            const wait = cfg.errorDelay * Math.min(consecutiveErrors, 6);
            console.error(`Backfill batch error for ${logAccount(account)}: ${detail} — retry ${consecutiveErrors}/3 after ${wait}ms`);
            await new Promise(r => setTimeout(r, wait));
            // Do NOT advance i — retry the same batch
          }
        }
      }

      console.log(`Backfill complete for ${logAccount(account)}/${folder}`);
      // Backfill inserts rows directly without going through adjustFolderCounts,
      // so folder counters would stay at 0 without this reconciliation step.
      await recountFolderRows(account.id, folder).catch(err => console.error(`Folder count update after backfill failed for ${logAccount(account)}/${folder}:`, err.message));
      this.broadcast({ type: 'backfill_complete', accountId: account.id }, account.user_id);
      // Backfill wrote rows the GTD tick's fingerprint can't detect (before==after); if this
      // folder is a designated GTD folder and any row changed, nudge GTD section clients. One emit per
      // affected folder (backfillAllFolders loops here); the client debounces. Gated cheaply
      // on gtd_enabled + changedCount>0 only.
      await emitSectionsChanged(this.pluginFacade, account, backfilledRows);
    } catch (err) {
      // extractImapError, not err.message: everything in this try block runs IMAP commands
      // (mailbox open, UID search, fetch), and imapflow rejects all of them with the same
      // Error('Command failed'). #474 reported screens of exactly that from this line, with
      // the server's own explanation discarded. Reported again after v3.5.3, because this
      // site was missed when the other log sites were converted.
      const detail = extractImapError(err);
      console.error(`Backfill failed for ${logAccount(account)}/${folder}:`, detail);
      // A refusal (or Yahoo's throttle-shaped AUTHENTICATE rejection) arms the shared
      // secondary backoff, and the entry guard above then stops the REST of the folder walk
      // for this run instead of paying one refused login per remaining folder.
      if (isConnectionRefusal(detail) || isAuthFailure(detail)) this._noteSecondaryRefusal(account);
    } finally {
      if (bfClient) { try { bfClient.close(); } catch { /* already disconnected */ } }
      this.backfillRunning.delete(backfillKey);
    }
  }

  // Insert auto-discovered contacts for inbound senders that don't already have a contact record.
  // Existing contacts (manual or sent-to) are never modified; is_auto=true entries are never
  // downgraded by this path.
  async upsertAutoContacts(userId, messages) {
    try {
      const abResult = await query(
        `INSERT INTO address_books (user_id, name) VALUES ($1, 'Personal')
         ON CONFLICT (user_id, name) DO UPDATE SET updated_at = NOW()
         RETURNING id`,
        [userId]
      );
      const addressBookId = abResult.rows[0].id;

      const upsertResults = await Promise.allSettled(
        messages
          .filter(msg => msg.fromEmail)
          .map(msg => {
            const primaryEmail = msg.fromEmail.toLowerCase();
            const displayName  = (msg.fromName || '').trim() || primaryEmail;
            const uid          = randomUUID();
            const emails       = JSON.stringify([{ value: primaryEmail, type: 'other', primary: true }]);
            const vcard        = generateVCard({ uid, displayName, emails: [{ value: primaryEmail, type: 'other', primary: true }] });
            return query(`
              INSERT INTO contacts (
                address_book_id, user_id, uid, vcard, etag,
                display_name, primary_email, emails, is_auto
              )
              VALUES ($1, $2, $3, $4, md5($4), $5, $6, $7::jsonb, true)
              ON CONFLICT (address_book_id, primary_email) WHERE primary_email IS NOT NULL DO NOTHING
            `, [addressBookId, userId, uid, vcard, displayName, primaryEmail, emails]);
          })
      );
      const inserted = upsertResults.filter(r => r.status === 'fulfilled' && r.value?.rowCount > 0).length;

      // Bump sync_token only when new contacts were actually added so CardDAV
      // clients that use getctag/sync-token pick up newly discovered senders.
      if (inserted > 0) {
        await query(
          'UPDATE address_books SET sync_token = gen_random_uuid()::text, updated_at = NOW() WHERE id = $1',
          [addressBookId]
        );
      }
    } catch (err) {
      console.warn(`upsertAutoContacts error for user ${userId}:`, err.message);
    }
  }

  // Fetch headers-only from IMAP for messages that have is_bulk IS NULL and update them.
  // Called at the end of backfillAllFolders so a manual reindex evaluates existing mail.
  async refreshBulkFlags(account) {
    const nullResult = await query(
      `SELECT id, uid, folder FROM messages
       WHERE account_id = $1 AND is_bulk IS NULL AND is_deleted = false
       ORDER BY folder, uid DESC
       LIMIT 5000`,
      [account.id]
    );
    if (nullResult.rows.length === 0) return;

    const byFolder = new Map();
    for (const { id, uid, folder } of nullResult.rows) {
      if (!byFolder.has(folder)) byFolder.set(folder, []);
      byFolder.get(folder).push({ id, uid: Number(uid) });
    }

    console.log(`Bulk flag refresh: ${nullResult.rows.length} unevaluated messages for ${logAccount(account)}`);

    for (const [folder, msgs] of byFolder) {
      let client = null;
      try {
        const row = (await query('SELECT * FROM email_accounts WHERE id = $1', [account.id])).rows[0];
        if (!row) return;
        const fresh = await ensureFreshToken(row);
        const { resolved, policy } = await resolveAccountHost(fresh);
        client = await connectImapClient(fresh, resolved, { policy }, 30000, 'Flag-sync connect');

        const uidToId = new Map(msgs.map(m => [m.uid, m.id]));
        const updates = [];

        const lock = await client.getMailboxLock(folder);
        try {
          const uidSet = msgs.map(m => m.uid).join(',');
          for await (const msg of client.fetch(uidSet, {
            uid: true,
            // From + the forwarders' recipient headers so an alias-forwarder's own List-Unsubscribe
            // is recognised and not taken as a bulk signal (#475).
            headers: ['list-unsubscribe', 'list-id', 'list-post', 'precedence', ...ALIAS_FORWARDER_HEADERS],
          }, { uid: true })) {
            const dbId = uidToId.get(msg.uid);
            if (dbId == null) continue;
            const h = parseHeadersInput(msg.headers);
            updates.push({ id: dbId, isBulk: detectBulkFromParsedHeaders(h) });
          }
        } finally {
          lock.release();
        }

        if (updates.length > 0) {
          await query(
            `UPDATE messages SET is_bulk = v.is_bulk
             FROM (SELECT unnest($1::uuid[]) AS id, unnest($2::boolean[]) AS is_bulk) AS v
             WHERE messages.id = v.id`,
            [updates.map(u => u.id), updates.map(u => u.isBulk)]
          );
        }
        console.log(`Bulk flag refresh: ${updates.length}/${msgs.length} updated in ${folder} for ${logAccount(account)}`);
      } catch (err) {
        console.warn(`Bulk flag refresh error for ${logAccount(account)}/${folder}: ${err.message}`);
      } finally {
        if (client) { try { client.close(); } catch { /* ignore */ } }
      }
    }
  }

  // Runs backfillMessages for every folder: INBOX first, then all others sequentially.
  // Skips provider-specific duplicate-view folders (e.g. Gmail's All Mail, Starred, Important)
  // to avoid storing tens of thousands of duplicate message rows.
  async backfillAllFolders(account) {
    if (this.backfillAllRunning.has(account.id)) return;
    this.backfillAllRunning.add(account.id);
    const host = (account.imap_host || '').toLowerCase();
    // Broadcast start BEFORE waiting on the per-host semaphore so a queued reindex shows as
    // "in progress" in the admin UI instead of looking idle while it waits for a slot. The
    // matching backfill_all_complete always fires from the finally, so the pair stays balanced.
    this.broadcast({ type: 'backfill_all_start', accountId: account.id }, account.user_id);
    let slotHeld = false;
    try {
      // Draw from the per-host background-connection budget (shared with the snippet indexer):
      // a user with many accounts on one provider would otherwise open a background connection
      // for every account at once, tripping connection limits. This only queues the background
      // catch-up — live sync (IDLE + the periodic interval) is unaffected and keeps flowing.
      await this._bgConnSem.acquire(host);
      slotHeld = true;
      const { skipFolderPatterns, skipFolderNames } = providerProfile(account);

      // INBOX first — highest priority, existing behaviour
      await this.backfillMessages(account, 'INBOX');

      // Then all other known folders (discovered at connect time by syncFolders). Not one the
      // server lists as \Noselect (a parent that exists only to hold folders, as a nested label's
      // does on GreenMail): selecting it fails, which cost a login and a 'Backfill failed' line on
      // every pass.
      const folderResult = await query(
        "SELECT path FROM folders WHERE account_id = $1 AND path != 'INBOX' AND NOT no_select ORDER BY path",
        [account.id]
      );

      for (const { path } of folderResult.rows) {
        const pathLower = path.toLowerCase();
        if (skipFolderPatterns.some(pat => pathLower.includes(pat))) continue;
        if (skipFolderNames.includes(pathLower)) continue;
        await this.backfillMessages(account, path).catch(err =>
          console.warn(`Backfill skipped ${logAccount(account)}/${path}: ${err.message}`)
        );
      }

    } finally {
      if (slotHeld) this._bgConnSem.release(host); // free the per-host slot for the next background job
      this.backfillAllRunning.delete(account.id);
      this.broadcast({ type: 'backfill_all_complete', accountId: account.id }, account.user_id);
      // Both jobs open fresh logins and check neither `enabled` nor the connection backoff. A
      // walk that stopped because the account was disabled or its logins were refused must not
      // be followed by more logins to it.
      const canLogIn = !this._secondaryConnectBlocked(account.id)
        && (await query('SELECT id FROM email_accounts WHERE id = $1 AND enabled', [account.id])).rows.length > 0;
      if (canLogIn) {
        // Both run as background jobs after the complete signal — neither should block the UI.
        this.refreshBulkFlags(account).catch(err =>
          console.warn(`Bulk flag refresh failed for ${logAccount(account)}:`, err.message)
        );
        this.startSnippetIndexer(account).catch(err =>
          console.error(`Snippet indexer failed for ${logAccount(account)}:`, err.message)
        );
      }
    }
  }

  // Called by the body-fetch route whenever a user opens a message that required a live
  // IMAP fetch. The timestamp is used by background jobs to back off during active sessions.
  noteUserActivity(accountId) {
    this.lastUserActivity.set(accountId, Date.now());
  }

  // Background job that fetches text snippets for messages that were backfilled without
  // body parts (the common case — backfill runs metadata-only for speed). Runs per-account
  // after backfill completes, and also at connect time for existing accounts.
  // Skipped for providers that throttle body fetches too aggressively to run at scale.
  // Processes most-recent messages first so the most useful results are indexed quickly.
  async startSnippetIndexer(account) {
    const cfg = providerProfile(account);
    if (!cfg.snippetIndex) return;

    if (this.snippetIndexerRunning.has(account.id)) return;
    // Honor the HOST-level circuit breaker for every caller (scheduler, post-connect, post-sync):
    // a connection-limit refusal is a property of the provider host shared by every account on
    // it, so once one account is refused none should retry until the backoff clears.
    const host = (account.imap_host || '').toLowerCase();
    const backoff = this.snippetBackoff.get(host);
    if (backoff && Date.now() < backoff.until) return;
    this.snippetIndexerRunning.add(account.id);

    // Rate limit: conservative batches so this doesn't affect normal usage.
    // Cap per run so a large account doesn't occupy an IMAP connection indefinitely;
    // the indexer resumes from where it left off on the next server startup.
    const batchSize = 50;
    const batchDelay = Math.max(cfg.batchDelay, 2000); // at least 2s between batches
    const MAX_BATCHES_PER_RUN = 200; // 10,000 messages max per session

    let siClient = null;
    // Hoisted so the finally can distinguish a productive run from one that failed
    // without indexing anything (the case that should trip the circuit breaker).
    let batchCount = 0;
    let failed = false;
    let refused = false; // provider refused a connection (at its per-host limit) — back off hard
    let slotHeld = false; // holding a per-host background-connection slot
    try {
      // Check if there's anything to index before opening a connection
      const countResult = await query(
        "SELECT count(*) FROM messages WHERE account_id = $1 AND (snippet IS NULL OR snippet = '') AND snippet_attempted_at IS NULL",
        [account.id]
      );
      const totalMissing = parseInt(countResult.rows[0].count);
      if (totalMissing === 0) return;

      logger.debug(`Snippet indexer: ${logAccount(account)} has ${totalMissing} messages without snippets`);

      // Draw from the per-host background-connection budget (shared with backfill) so every
      // account on one provider host shares a bounded number of background connections instead
      // of each opening its own and tripping the provider's per-IP limit. Acquired only once
      // there is work to do; released in the finally.
      await this._bgConnSem.acquire(host);
      slotHeld = true;

      const openClient = async () => {
        if (siClient) { try { siClient.close(); } catch { /* already disconnected */ } siClient = null; }
        const row = (await query('SELECT * FROM email_accounts WHERE id = $1', [account.id])).rows[0];
        if (!row) throw new Error('Account deleted');
        const fresh = await ensureFreshToken(row);
        const { resolved, policy } = await resolveAccountHost(fresh);
        siClient = await connectImapClient(fresh, resolved, { policy }, 30000, 'Snippet indexer connect');
      };

      await openClient();

      // Get distinct folders that have unindexed messages
      const foldersResult = await query(
        `SELECT folder, count(*) as cnt FROM messages
         WHERE account_id = $1 AND (snippet IS NULL OR snippet = '') AND snippet_attempted_at IS NULL
         GROUP BY folder ORDER BY cnt DESC`,
        [account.id]
      );

      let consecutiveErrors = 0;
      for (const { folder } of foldersResult.rows) {
        let done = false;
        while (!done) {
          // Stop if account was deleted
          const alive = await query('SELECT id FROM email_accounts WHERE id = $1', [account.id]);
          if (!alive.rows.length) return;

          // Reconnect periodically to keep the connection fresh
          if (batchCount > 0 && batchCount % 20 === 0) {
            await openClient().catch(err => {
              console.error(`Snippet indexer reconnect failed: ${err.message}`);
            });
          }

          if (batchCount >= MAX_BATCHES_PER_RUN) {
            const remaining = await query(
              "SELECT count(*) FROM messages WHERE account_id = $1 AND (snippet IS NULL OR snippet = '') AND snippet_attempted_at IS NULL",
              [account.id]
            );
            console.log(`Snippet indexer paused for ${logAccount(account)} after ${batchCount} batches — ${remaining.rows[0].count} remaining, will resume on next startup`);
            return;
          }

          const batchResult = await query(
            `SELECT uid FROM messages
             WHERE account_id = $1 AND folder = $2 AND (snippet IS NULL OR snippet = '') AND snippet_attempted_at IS NULL
             ORDER BY date DESC LIMIT $3`,
            [account.id, folder, batchSize]
          );
          if (!batchResult.rows.length) { done = true; break; }

          const uids = batchResult.rows.map(r => r.uid);
          try {
            const lock = await siClient.getMailboxLock(folder);
            try {
              const refused = await fetchSnippetBatch(siClient, uids, async (msg) => {
                try {
                  const parsed = await parseMessage(msg);
                  if (parsed.snippet) {
                    await query(
                      `UPDATE messages SET snippet = $1
                       WHERE account_id = $2 AND uid = $3 AND folder = $4
                         AND (snippet IS NULL OR snippet = '')`,
                      [sanitizeStr(parsed.snippet), account.id, msg.uid, folder]
                    );
                  }
                } catch { /* skip snippet on parse/update failure */ }
              }, { structureFirst: this.snippetStructureFirst.has(account.id) });
              if (refused) {
                this.snippetStructureFirst.add(account.id);
                console.log(`Snippet indexer: ${logAccount(account)} refuses guessed body parts; reading each message's structure first from now on`);
              }
            } finally {
              lock.release();
            }
            // Mark every message in this batch that still has no snippet as attempted, so a
            // fetched-but-empty (or server-missing) message is never re-selected — this is what
            // guarantees the backlog drains by one batch per iteration instead of looping on the
            // same un-snippetable rows forever (#379).
            await query(
              `UPDATE messages SET snippet_attempted_at = NOW()
               WHERE account_id = $1 AND folder = $2 AND uid = ANY($3::bigint[])
                 AND (snippet IS NULL OR snippet = '') AND snippet_attempted_at IS NULL`,
              [account.id, folder, uids]
            );
            batchCount++;
            consecutiveErrors = 0;
          } catch (err) {
            consecutiveErrors++;
            console.error(`Snippet indexer batch error ${logAccount(account)}/${folder}:`, extractImapError(err));
            // Connection refusal = the provider is at its per-host/per-IP connection limit
            // (iCloud especially, or many accounts on one server, right after a startup backfill
            // burst). Reopening a fresh connection to retry would only pile on more pressure and
            // can starve the live sync/IDLE connection — the exact failure that lets new mail slip
            // through. Stop this run and back the whole host off hard instead; the 10-minute
            // scheduler resumes the backlog once the provider is calm.
            // extractImapError, not err.message: every rejection is the generic 'Command failed'
            // until the server's own text is pulled out, so this never armed the host backoff.
            if (isConnectionRefusal(extractImapError(err))) {
              failed = true;
              refused = true;
              console.log(`Snippet indexer backing off ${logAccount(account)} — provider refusing connections (at limit)`);
              return;
            }
            await new Promise(r => setTimeout(r, cfg.errorDelay));
            if (consecutiveErrors >= 3) {
              failed = true;
              console.log(`Snippet indexer aborting for ${logAccount(account)} after ${consecutiveErrors} consecutive errors — will resume on next startup`);
              return;
            }
            await openClient();
          }

          // Pause longer when the user is actively opening messages so background
          // IMAP traffic doesn't compete with click-time body fetches.
          const quietFor = Date.now() - (this.lastUserActivity.get(account.id) || 0);
          const extraDelay = quietFor < QUIET_WINDOW_MS ? QUIET_WINDOW_MS - quietFor : 0;
          await new Promise(r => setTimeout(r, batchDelay + extraDelay));
        }
      }

      console.log(`Snippet indexer complete for ${logAccount(account)} (${batchCount} batches)`);
    } catch (err) {
      failed = true;
      console.error(`Snippet indexer error ${logAccount(account)}:`, extractImapError(err));
    } finally {
      // close(), not logout(): the per-host slot below is released only after this, so a
      // hung logout would stop background work for every account on the host.
      if (siClient) { try { siClient.close(); } catch { /* already disconnected */ } }
      if (slotHeld) this._bgConnSem.release(host); // free the per-host slot for the next background job
      this.snippetIndexerRunning.delete(account.id);
      // HOST-level circuit breaker: a run that failed without indexing a single batch (e.g. the
      // provider refusing the extra connection at its per-host limit) backs the whole host off
      // exponentially so the scheduler stops reopening competing IMAP connections for every
      // account on it. Any progress — or a clean/no-work finish — clears the host's backoff.
      // Back off when the run made no progress, OR when the provider refused a connection at
      // its limit even if some batches got through — in the refusal case, continuing to reopen
      // connections on the 10-minute cadence keeps competing with the live sync during exactly
      // the window when new mail must not be missed.
      if (refused || (failed && batchCount === 0)) {
        const failures = (this.snippetBackoff.get(host)?.failures || 0) + 1;
        const delay = Math.min(SNIPPET_BACKOFF_BASE_MS * 2 ** (failures - 1), SNIPPET_BACKOFF_MAX_MS);
        this.snippetBackoff.set(host, { failures, until: Date.now() + delay });
        console.log(`Snippet indexer backing off ${logAccount(account)} for ${Math.round(delay / 60000)}m (failure #${failures})`);
      } else {
        this.snippetBackoff.delete(host);
      }
    }
  }

  async appendToFolder(account, folder, rawMessage, flags = ['\\Seen']) {
    let uid = null;
    // Without the pool's stall timeout. Node counts an upload as activity only while part
    // of it is still queued in this process, so the tail draining from the kernel's send
    // buffer and the server storing the message both read as silence: a large APPEND on a
    // slow uplink would be closed at 45s with the server still receiving it.
    await withFreshClient(account, async (client) => {
      const result = await client.append(folder, rawMessage, flags);
      if (result === false) throw new Error('IMAP append returned false — server did not confirm message was stored');
      if (result && typeof result.uid === 'number') uid = result.uid;
    }, { stallTimeout: false });
    console.log(`Appended to IMAP ${logAccount(account)}/${folder} uid=${uid}`);
    return { uid, folder };
  }

  async appendToSent(account, folder, rawMessage) {
    return this.appendToFolder(account, folder, rawMessage, ['\\Seen']);
  }

  // Persist authoritative Sent metadata right after SMTP/APPEND so a later IMAP sync
  // with an incomplete ENVELOPE (common for multipart/related inline-image mail) cannot
  // wipe subject/from/to.
  async upsertSentMessageRecord(account, folder, uid, {
    messageId,
    providerMsgid = null,
    subject,
    fromName,
    fromEmail,
    to = [],
    cc = [],
    bcc = [],
    snippet = '',
    date = new Date(),
    inReplyTo = null,
    references = null,
    hasAttachments = false,
  }) {
    if (!uid || !folder) return;
    const msgId = sanitizeStr(messageId);
    // Thread the Sent copy into its conversation the same way a real sync does — via the
    // RFC 5322 References/In-Reply-To chain — instead of rooting it at its own Message-ID.
    // Self-rooting orphaned every sent message into its own thread, showing as a duplicate
    // "shadow" separate from the conversation (#378).
    const threadId = msgId
      ? await computeThreadId(account.id, msgId, sanitizeStr(inReplyTo), sanitizeStr(references), capSubject(sanitizeStr(subject)),
        { fromEmail, to, cc, own: account.email_address })
      : null;
    await query(`
      INSERT INTO messages (
        account_id, uid, folder, message_id, subject,
        from_name, from_email, to_addresses, cc_addresses,
        date, snippet, is_read, is_starred, has_attachments, flags, thread_id, bcc_addresses,
        in_reply_to, thread_references, provider_msgid
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10,$11,true,false,$14,'[]',$12,$13::jsonb,$15,$16,$17)
      ON CONFLICT (account_id, uid, folder) DO UPDATE SET
        provider_msgid = COALESCE(EXCLUDED.provider_msgid, messages.provider_msgid),
        message_id = COALESCE(EXCLUDED.message_id, messages.message_id),
        subject = CASE
          WHEN EXCLUDED.subject IS NOT NULL AND EXCLUDED.subject <> '' AND EXCLUDED.subject <> '(no subject)'
          THEN EXCLUDED.subject ELSE messages.subject END,
        from_name = COALESCE(NULLIF(EXCLUDED.from_name, ''), messages.from_name),
        from_email = COALESCE(NULLIF(EXCLUDED.from_email, ''), messages.from_email),
        to_addresses = CASE
          WHEN EXCLUDED.to_addresses::text IS NOT NULL AND EXCLUDED.to_addresses::text <> '[]'
          THEN EXCLUDED.to_addresses ELSE messages.to_addresses END,
        cc_addresses = CASE
          WHEN EXCLUDED.cc_addresses::text IS NOT NULL AND EXCLUDED.cc_addresses::text <> '[]'
          THEN EXCLUDED.cc_addresses ELSE messages.cc_addresses END,
        -- Sent mail's Bcc (#585). NULL when there was none, so an update without one keeps it.
        bcc_addresses = COALESCE(EXCLUDED.bcc_addresses, messages.bcc_addresses),
        date = EXCLUDED.date,
        snippet = CASE WHEN EXCLUDED.snippet <> '' THEN EXCLUDED.snippet ELSE messages.snippet END,
        is_read = true,
        -- Written before a sync gets to the row, it would otherwise keep false: sync skips uids it
        -- already holds, and storing the body later never sets it.
        has_attachments = messages.has_attachments OR EXCLUDED.has_attachments,
        -- Same reason: a reply to this Sent copy chains its References from them.
        in_reply_to = COALESCE(messages.in_reply_to, EXCLUDED.in_reply_to),
        thread_references = COALESCE(messages.thread_references, EXCLUDED.thread_references),
        -- #378: adopt the freshly computed conversation root if the stored row was self-rooted.
        thread_id = CASE
          WHEN messages.thread_id = messages.message_id
               AND EXCLUDED.thread_id IS NOT NULL
               AND EXCLUDED.thread_id <> messages.message_id
          THEN EXCLUDED.thread_id
          ELSE COALESCE(messages.thread_id, EXCLUDED.thread_id)
        END
    `, [
      account.id, uid, folder, msgId,
      capSubject(sanitizeStr(subject || '(no subject)')),
      sanitizeStr(fromName || ''), sanitizeStr(fromEmail || ''),
      JSON.stringify(to), JSON.stringify(cc),
      safeDate(date), sanitizeStr(snippet || ''), threadId,
      Array.isArray(bcc) && bcc.length ? JSON.stringify(bcc) : null,
      Boolean(hasAttachments),
      sanitizeStr(inReplyTo) || null, sanitizeStr(references) || null,
      providerProfile(account).labelStore ? providerMsgid : null,
    ]);
  }

  // Persist a local Drafts row immediately after appending a draft to IMAP, so the
  // composer can reopen it (recipient / subject / body) without waiting for a folder
  // re-sync. On a flaky connection that re-sync can be delayed or fail, which used to
  // leave the reopened draft blank because the row it reads from didn't exist yet.
  // Mirrors upsertSentMessageRecord but also stores the body and the \Draft flag, and the Bcc,
  // whose only other copy is the IMAP draft itself.
  // A later real sync of the same (account, uid, folder) keeps these local values
  // (its own upsert COALESCEs the existing body/subject/recipients).
  async upsertDraftMessageRecord(account, folder, uid, {
    messageId,
    providerMsgid = null,
    subject,
    fromName,
    fromEmail,
    to = [],
    cc = [],
    bcc = [],
    inReplyTo = null,
    references = null,
    threadId = null,
    hasAttachments = false,
    snippet = '',
    bodyHtml = null,
    bodyText = null,
    date = new Date(),
  }) {
    if (!uid || !folder) return;
    const msgId = sanitizeStr(messageId);
    await query(`
      INSERT INTO messages (
        account_id, uid, folder, message_id, subject,
        from_name, from_email, to_addresses, cc_addresses,
        in_reply_to, date, snippet, is_read, is_starred, has_attachments,
        flags, body_html, body_text, thread_id, bcc_addresses, thread_references, provider_msgid
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10,$11,$12,true,false,$19,$13::jsonb,$14,$15,$16,$17::jsonb,$18,$20)
      ON CONFLICT (account_id, uid, folder) DO UPDATE SET
        provider_msgid = COALESCE(EXCLUDED.provider_msgid, messages.provider_msgid),
        message_id = COALESCE(EXCLUDED.message_id, messages.message_id),
        subject = CASE
          WHEN EXCLUDED.subject IS NOT NULL AND EXCLUDED.subject <> '' AND EXCLUDED.subject <> '(no subject)'
          THEN EXCLUDED.subject ELSE messages.subject END,
        from_name = COALESCE(NULLIF(EXCLUDED.from_name, ''), messages.from_name),
        from_email = COALESCE(NULLIF(EXCLUDED.from_email, ''), messages.from_email),
        to_addresses = CASE
          WHEN EXCLUDED.to_addresses::text IS NOT NULL AND EXCLUDED.to_addresses::text <> '[]'
          THEN EXCLUDED.to_addresses ELSE messages.to_addresses END,
        cc_addresses = CASE
          WHEN EXCLUDED.cc_addresses::text IS NOT NULL AND EXCLUDED.cc_addresses::text <> '[]'
          THEN EXCLUDED.cc_addresses ELSE messages.cc_addresses END,
        in_reply_to = COALESCE(EXCLUDED.in_reply_to, messages.in_reply_to),
        thread_references = EXCLUDED.thread_references,
        thread_id = EXCLUDED.thread_id,
        has_attachments = EXCLUDED.has_attachments,
        date = EXCLUDED.date,
        snippet = CASE WHEN EXCLUDED.snippet <> '' THEN EXCLUDED.snippet ELSE messages.snippet END,
        flags = EXCLUDED.flags,
        body_html = COALESCE(EXCLUDED.body_html, messages.body_html),
        body_text = COALESCE(EXCLUDED.body_text, messages.body_text),
        -- No keep-old guard like to/cc: sync never writes Bcc, so this save is its only source.
        bcc_addresses = EXCLUDED.bcc_addresses
    `, [
      account.id, uid, folder, msgId,
      capSubject(sanitizeStr(subject || '(no subject)')),
      sanitizeStr(fromName || ''), sanitizeStr(fromEmail || ''),
      JSON.stringify(Array.isArray(to) ? to : []), JSON.stringify(Array.isArray(cc) ? cc : []),
      inReplyTo || null, safeDate(date), sanitizeStr(snippet || ''),
      JSON.stringify(['\\Draft', '\\Seen']),
      bodyHtml != null ? sanitizeStr(bodyHtml) : null,
      bodyText != null ? sanitizeStr(bodyText) : null,
      // Cut like every thread id, so a long root id cannot overflow the thread_key indexes (#892).
      capHeaderField(threadId || headerIds(references)[0] || inReplyTo || msgId || null),
      JSON.stringify(Array.isArray(bcc) ? bcc : []),
      references,
      Boolean(hasAttachments),
      providerProfile(account).labelStore ? providerMsgid : null,
    ]);
  }

  async findReplyDrafts(account, paths, messageIds) {
    if (!paths.length || !messageIds.length) return [];
    const key = `${account.id}:${JSON.stringify(paths)}:${JSON.stringify(messageIds)}`;
    if (this._replyDraftQueries.has(key)) return this._replyDraftQueries.get(key);
    if (this._replyDraftQueries.size >= 100) throw new Error('Reply draft lookup is busy; try again');
    const task = (async () => {
      await this._replyDraftSem.acquire(account.id, { timeoutMs: 30000 });
      const host = (account.imap_host || '').toLowerCase();
      let hostHeld = false;
      try {
        const blocked = this._secondaryConnectBlocked(account.id);
        if (blocked) {
          throw Object.assign(new Error('Mail server is limiting connections for this account'), {
            providerRefusing: true, retryAfterMs: Math.max(0, blocked.until - Date.now()),
          });
        }
        await this._bgConnSem.acquire(host, { timeoutMs: 30000 });
        hostHeld = true;
        try {
          const result = await withFreshLogin(account, client =>
            this._findReplyDraftsWithClient(account, paths, messageIds, client));
          this._clearSecondaryCooldown(account.id);
          return result;
        } catch (err) {
          const detail = extractImapError(err);
          if (isConnectionRefusal(detail) || isAuthFailure(detail)) this._noteSecondaryRefusal(account);
          throw err;
        }
      } finally {
        if (hostHeld) this._bgConnSem.release(host);
        this._replyDraftSem.release(account.id);
      }
    })().finally(() => this._replyDraftQueries.delete(key));
    this._replyDraftQueries.set(key, task);
    return task;
  }

  async confirmReplyDraft(account, draft) {
    // After fetching the body, recheck only its physical UID and current RFC
    // headers. Reuse the pool instead of repeating every Drafts search/login.
    return withFreshClient(account, client =>
      this._ingestDraftUidWithClient(account, draft.folder, draft.uid, client));
  }

  async _findReplyDraftsWithClient(account, paths, messageIds, client) {
    const found = await searchReplyDraftUids(client, paths, messageIds);
    const rows = [];
    for (const folder of paths) {
      const uids = found.filter(item => item.folder === folder).map(item => item.uid);
      if (!uids.length) continue;
      const lock = await client.getMailboxLock(folder);
      try {
        for (let i = 0; i < uids.length; i += 50) {
          for await (const msg of client.fetch(uids.slice(i, i + 50).join(','), {
            uid: true, flags: true, envelope: true, bodyStructure: true, internalDate: true, headers: true,
          }, { uid: true })) {
            if (!uids.includes(Number(msg.uid))) continue;
            const row = await this._ingestDraftUidWithClient(account, folder, msg.uid, client, msg);
            if (row) rows.push(row);
          }
        }
      } finally {
        lock.release();
      }
    }
    return rows;
  }

  async _ingestDraftUidWithClient(account, folder, uid, client, fetched = null) {
    let msg = fetched;
    if (!msg) {
      const lock = await client.getMailboxLock(folder);
      try {
        for await (const item of client.fetch(String(uid), {
          uid: true, flags: true, envelope: true, bodyStructure: true, internalDate: true, headers: true,
        }, { uid: true })) if (Number(item.uid) === Number(uid)) msg = item;
      } finally {
        lock.release();
      }
    }
    if (!msg) return null;
    if (!msg.bodyStructure || !msg.headers?.length) throw new Error('Incomplete reply draft headers or structure');
    const parsed = await parseMessage(msg);
    if (parsed.flags?.includes('\\Deleted')) return null;
    const bcc = parseMailboxList(parsed.parsedHeaders?.bcc || '');
    const structure = { textParts: [], attachments: [], inlineImages: [], calendarParts: [] };
    walkStructure(msg.bodyStructure, structure);
    const threadId = await computeThreadId(account.id, parsed.messageId, parsed.inReplyTo,
      parsed.references, parsed.subject, { fromEmail: parsed.fromEmail, to: parsed.to,
        cc: parsed.cc, own: account.email_address, isBulk: parsed.isBulk });
    const uidValidity = String(client.mailbox?.uidValidity || '');
    const validIdentity = Boolean(parsed.messageId) && headerIds(parsed.messageId)[0] === parsed.messageId;
    const sameIdentity = `messages.message_id = EXCLUDED.message_id AND $19
      AND $18 <> '' AND EXISTS (SELECT 1 FROM folders f
        WHERE f.account_id = EXCLUDED.account_id AND f.path = EXCLUDED.folder
          AND f.uid_validity::text = $18)`;
    // All fields come from this live FETCH. Reusing a UID after UIDVALIDITY changes must
    // never pair the new headers with an old body's cache or an old recipient list.
    const { rows } = await query(`
      INSERT INTO messages (account_id, uid, folder, message_id, subject, from_name, from_email,
        to_addresses, cc_addresses, bcc_addresses, in_reply_to, thread_references, thread_id,
        date, flags, has_attachments, attachments, is_read, provider_msgid)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10::jsonb,$11,$12,$13,$14,$15::jsonb,$16,$17::jsonb,true,$20)
      ON CONFLICT (account_id, uid, folder) DO UPDATE SET
        provider_msgid = EXCLUDED.provider_msgid,
        message_id = EXCLUDED.message_id, subject = EXCLUDED.subject,
        from_name = EXCLUDED.from_name, from_email = EXCLUDED.from_email,
        to_addresses = EXCLUDED.to_addresses, cc_addresses = EXCLUDED.cc_addresses,
        bcc_addresses = EXCLUDED.bcc_addresses, in_reply_to = EXCLUDED.in_reply_to,
        thread_references = EXCLUDED.thread_references,
        thread_id = CASE WHEN ${sameIdentity} THEN
          CASE WHEN messages.thread_id = messages.message_id
            AND EXCLUDED.thread_id IS NOT NULL AND EXCLUDED.thread_id <> EXCLUDED.message_id
            THEN EXCLUDED.thread_id ELSE COALESCE(messages.thread_id, EXCLUDED.thread_id) END
          ELSE EXCLUDED.thread_id END,
        date = EXCLUDED.date, flags = EXCLUDED.flags, has_attachments = EXCLUDED.has_attachments,
        attachments = EXCLUDED.attachments,
        body_html = CASE WHEN ${sameIdentity} THEN messages.body_html ELSE NULL END,
        body_text = CASE WHEN ${sameIdentity} THEN messages.body_text ELSE NULL END, is_deleted = false
      RETURNING id, thread_id`, [account.id, uid, folder, parsed.messageId, parsed.subject || '(no subject)',
      parsed.fromName || '', parsed.fromEmail || '', JSON.stringify(parsed.to || []),
      JSON.stringify(parsed.cc || []), JSON.stringify(bcc), parsed.inReplyTo || null,
      parsed.references || null, threadId || null, safeDate(parsed.date),
      JSON.stringify(parsed.flags || []), parsed.hasAttachments, JSON.stringify(structure.attachments),
      uidValidity, validIdentity, providerProfile(account).labelStore ? parsed.providerMsgid || null : null]);
    if (!rows.length) throw new Error('Draft ingestion did not persist a row');
    return { id: rows[0].id, account_id: account.id, uid, folder, message_id: parsed.messageId,
      subject: parsed.subject || '', from_email: parsed.fromEmail, from_name: parsed.fromName,
      to_addresses: parsed.to || [], cc_addresses: parsed.cc || [], bcc_addresses: bcc,
      in_reply_to: parsed.inReplyTo, thread_references: parsed.references, thread_id: rows[0].thread_id,
      date: parsed.date, has_attachments: parsed.hasAttachments, attachments: structure.attachments,
      attachments_complete: true, uid_validity: uidValidity };
  }

  // Whether the account's folders are label memberships (Gmail): removing a message from one
  // drops that label and leaves the message in All Mail, which MailFlow does not sync.
  isLabelStore(account) {
    return providerProfile(account).labelStore === true;
  }

  // Whether the server names a moved message's new uid (UIDPLUS). Without it a moved row keeps
  // its old uid at the destination, where it can name another message until a sync. A failed
  // check answers no.
  async supportsUidPlus(account) {
    try {
      return await withFreshClient(account, async client => client.capabilities?.has('UIDPLUS') === true);
    } catch (err) {
      console.warn(`UIDPLUS check failed for account ${account.id}: ${err.message}`);
      return false;
    }
  }

  // A cached sibling is not evidence that mail survives an automatic label strip.
  // Check the exact physical UID and RFC identity on the server, without SEARCH's
  // substring matching. Errors propagate so the caller conservatively keeps mail.
  async hasMessageCopy(account, uid, folder, messageId) {
    const bare = value => String(value || '').replace(/[<>]/g, '').trim();
    const expected = bare(messageId);
    const physicalUid = Number(uid); // PostgreSQL BIGINT rows use strings.
    if (!expected || !folder || !Number.isSafeInteger(physicalUid) || physicalUid <= 0) return false;
    return withFreshClient(account, async client => {
      const lock = await client.getMailboxLock(folder);
      try {
        for await (const message of client.fetch(String(physicalUid), { uid: true, envelope: true }, { uid: true })) {
          if (message.uid === physicalUid) return bare(message.envelope?.messageId) === expected;
        }
        return false;
      } finally {
        lock.release();
      }
    });
  }

  async findUidByMessageId(account, folder, messageId) {
    if (!messageId || !folder) return null;
    const mid = String(messageId).replace(/[<>]/g, '').trim();
    if (!mid) return null;
    return withFreshClient(account, async (client) => {
      const lock = await client.getMailboxLock(folder);
      try {
        const uids = await client.search({ header: { 'Message-ID': mid } }, { uid: true });
        if (!uids?.length) return null;
        return uids[uids.length - 1];
      } finally {
        lock.release();
      }
    });
  }

  // Syncs the most recent messages in a specific folder on demand.
  // Called when the user navigates to a folder that has no local messages yet.
  // Uses a pooled connection — does NOT touch the main sync connection.
  async syncFolderOnDemand(account, folder, { freshAfterActive = false } = {}, waitDeadline = Date.now() + 30000) {
    const key = `${account.id}:${folder}`;
    const active = this.onDemandSyncing.get(key);
    if (active) {
      console.log(`syncFolderOnDemand waiting (already running): ${logAccount(account)}/${folder}`);
      try {
        await raceTimeout(active.promise, Math.max(0, waitDeadline - Date.now()), 'Active folder sync');
      } catch (err) {
        // A timed-out owner may still be writing. Leave its claim intact rather than start a
        // competing sync; callers can proceed, but freshness can resume only after this claim releases.
        console.warn(`Active folder sync wait failed for ${logAccount(account)}/${folder}: ${err.message}`);
        throw err;
      }
      if (!freshAfterActive) return;
      // A sync that started before a non-UIDPLUS COPY may not have observed the new destination
      // row. Once that older owner settles, take a new claim and perform one post-copy pass.
      if (this.onDemandSyncing.get(key) === active) this.onDemandSyncing.delete(key);
      return this.syncFolderOnDemand(account, folder, {}, waitDeadline);
    }

    const task = (async () => {
      console.log(`syncFolderOnDemand start: ${logAccount(account)}/${folder}`);
      try {
        await this.syncFolderViaPool(account, folder);
        console.log(`syncFolderOnDemand done: ${logAccount(account)}/${folder}`);
        // sync_complete fires mailflow:refresh in the frontend, reloading the message list
        this.broadcast({ type: 'sync_complete', accountId: account.id }, account.user_id);
      } catch (err) {
        console.error(`On-demand sync error ${logAccount(account)}/${folder}:`, err.message);
        throw err;
      }
    })();
    const entry = { promise: task, release: null };
    this.onDemandSyncing.set(key, entry);
    try {
      return await task;
    } finally {
      if (this.onDemandSyncing.get(key) === entry) this.onDemandSyncing.delete(key);
    }
  }

  _tryClaimFolderSync(accountId, folder) {
    const key = `${accountId}:${folder}`;
    if (this.onDemandSyncing.has(key)) return false;
    let release;
    const promise = new Promise(resolve => { release = resolve; });
    this.onDemandSyncing.set(key, { promise, release });
    return true;
  }

  _releaseFolderSync(accountId, folder) {
    const key = `${accountId}:${folder}`;
    const entry = this.onDemandSyncing.get(key);
    // Core-owned work releases its own entry in finally; the facade cannot cancel it.
    if (!entry?.release) return;
    entry.release();
    if (this.onDemandSyncing.get(key) === entry) this.onDemandSyncing.delete(key);
  }

  // Periodically pull new mail into the special-use spam/Junk folder. Server-side spam filtering
  // delivers straight into Junk, bypassing INBOX — so the INBOX-only live sync never sees it and the
  // folder (and its unread badge) would only update when the user manually opens it. Runs on the slow
  // folder-sync cadence (~30 min, from the sync tick), on a fresh POOLED connection so the INBOX IDLE
  // connection is undisturbed, and gated by the per-host background-connection semaphore (_bgConnSem,
  // shared with backfill/snippet indexing) so many accounts on one provider can't all open a spam-poll
  // connection at once. Reuses the onDemandSyncing guard so it never collides with a user opening the
  // same folder. Broadcasts folders_synced (badge refresh only) rather than sync_complete, so it never
  // reloads the user's open message list; syncMessages' own new_messages event is inert here because
  // the frontend gates alerts/sounds and the list refresh to INBOX / the visible folder. Best-effort;
  // all failures are non-fatal.
  async _syncSpamFolder(account) {
    // Spam sync rides the pool. While the secondary backoff is armed and no pooled session
    // exists, a run could only hit the grow gate — whose typed fail-fast the beta reporter's
    // log then counted as a Yahoo refusal, though it costs zero logins (#474 round 5
    // follow-up: the one line their 7-hour table flagged). Skip quietly like reconcile
    // does; the next slow-cadence tick retries.
    if (this._secondaryConnectBlocked(account.id) && !hasIdlePooledClient(connectionPools, account.id)) return;
    let spamPath;
    try {
      spamPath = await resolveSpamFolder(account.id, account.folder_mappings);
    } catch { return; }
    if (!spamPath) return;
    if (!this._tryClaimFolderSync(account.id, spamPath)) return;
    const host = (account.imap_host || '').toLowerCase();
    try {
      await this._bgConnSem.acquire(host);
      try {
        await withFreshClient(account, async (client) => {
          await this.syncMessages(account, client, spamPath, 50, false, true);
        });
        this.broadcast({ type: 'folders_synced', accountId: account.id }, account.user_id);
      } finally {
        this._bgConnSem.release(host);
      }
    } catch (err) {
      console.warn(`Periodic spam sync failed for ${logAccount(account)}/${spamPath}:`, err.message);
    } finally {
      this._releaseFolderSync(account.id, spamPath);
    }
  }

  // Pre-fetch and cache the body for newly arrived messages immediately after sync.
  // Called in the background (via setImmediate) so it doesn't block the sync path.
  // By the time the user clicks the email (typically 2–10s later), the body is already
  // in the DB and the click returns instantly without a live IMAP round-trip.
  async prefetchNewMessageBodies(account, messages) {
    for (const msg of messages) {
      try {
        // Skip if body already cached (concurrent click may have triggered this too)
        const existing = await query(
          'SELECT id FROM messages WHERE id = $1 AND (body_html IS NOT NULL OR body_text IS NOT NULL)',
          [msg.id]
        );
        if (existing.rows.length) continue;

        const { html, text, attachments, cidsComplete } = await this.fetchMessageBody(
          account, msg.uid, msg.folder || 'INBOX', { background: true }
        );
        const safeHtml = (html && sanitizeEmail(html)) || null;
        if (safeHtml || text) {
          const snip = snippetFromBody(text, safeHtml || html);
          await query(
            `UPDATE messages
             SET body_html = $1, body_text = $2, attachments = $3,
                 snippet = CASE WHEN $5 != '' THEN $5 ELSE snippet END
             WHERE id = $4`,
            // Marked when fetched completely, so it is not fetched again for its images (utils/cidRefs.js).
            [sanitizeStr(settleCids(safeHtml, cidsComplete)), sanitizeStr(text), JSON.stringify(attachments || []), msg.id, sanitizeStr(snip)]
          );
        }
      } catch (err) {
        console.warn(`Body prefetch failed for uid ${msg.uid}:`, err.message);
      }
    }
  }

  // Background body prefetch for messages currently visible in a folder.
  // Called after GET /messages responds so the user gets a fast first impression
  // without waiting for this work. Respects the quiet window — pauses between
  // messages when the user is actively clicking so live fetches stay snappy.
  // Skipped for providers that throttle background body fetching (e.g. Gmail).
  async prefetchFolderBodies(accountId, messageIds) {
    if (!messageIds.length) return;

    const accountResult = await query('SELECT * FROM email_accounts WHERE id = $1', [accountId]);
    if (!accountResult.rows.length) return;
    const account = accountResult.rows[0];
    if (!providerProfile(account).snippetIndex) return;

    const uncachedResult = await query(
      `SELECT id, uid, folder FROM messages
       WHERE id = ANY($1::uuid[]) AND body_html IS NULL AND body_text IS NULL`,
      [messageIds]
    );
    if (!uncachedResult.rows.length) return;

    // Background work, so it honors the secondary backoff before opening anything. Without
    // this the loop would start a fresh run on every folder view while the provider is still
    // refusing, which is how #474's account kept paying for connections it could not get.
    const blocked = this._secondaryConnectBlocked(accountId);
    if (blocked) {
      logger.debug(`Body prefetch skipped for ${logAccount(account)}: backing off ${Math.round((blocked.until - Date.now()) / 1000)}s`);
      return;
    }

    let consecutiveErrors = 0;
    for (const msg of uncachedResult.rows) {
      const quietFor = Date.now() - (this.lastUserActivity.get(accountId) || 0);
      if (quietFor < QUIET_WINDOW_MS) {
        await new Promise(r => setTimeout(r, QUIET_WINDOW_MS - quietFor));
      }

      try {
        const existing = await query(
          'SELECT id FROM messages WHERE id = $1 AND (body_html IS NOT NULL OR body_text IS NOT NULL)',
          [msg.id]
        );
        if (existing.rows.length) continue;

        const { html, text, attachments, cidsComplete } = await this.fetchMessageBody(account, msg.uid, msg.folder, { background: true });
        const safeHtml = (html && sanitizeEmail(html)) || null;
        if (safeHtml || text) {
          const snip = snippetFromBody(text, safeHtml || html);
          await query(
            `UPDATE messages
             SET body_html = $1, body_text = $2, attachments = $3,
                 snippet = CASE WHEN $5 != '' THEN $5 ELSE snippet END
             WHERE id = $4`,
            // Marked when fetched completely, so it is not fetched again for its images (utils/cidRefs.js).
            [sanitizeStr(settleCids(safeHtml, cidsComplete)), sanitizeStr(text), JSON.stringify(attachments || []), msg.id, sanitizeStr(snip)]
          );
        }
      } catch (err) {
        // Our own fetchMessageBody gate, not a provider event: the backoff it reports is
        // already armed, so stop the run at once. Burning it through the consecutive-error
        // count instead printed three 'Mail server is limiting connections' lines per folder
        // view, which is the noisy block the #474 reporter pasted back at us.
        if (err?.providerRefusing) return;
        const detail = extractImapError(err);
        console.warn(`Folder body prefetch failed for uid ${msg.uid}:`, detail);

        // Stop the run instead of walking the rest of the list. Each iteration draws its own
        // connection, so against a provider that is refusing, continuing turns one refusal
        // into one more for every remaining message and consumes the account's connection
        // budget. #474 reported that after v3.5.3: prefetch failures across a folder's UIDs,
        // then 'IMAP connections busy' on unrelated work like deleting mail, because this
        // loop had taken the pool.
        //
        // Two guards, matching the thresholds the snippet indexer uses:
        //  - an explicit refusal stops the run at the first one, rather than waiting for the
        //    consecutive count, because the provider has already said it is at its limit;
        //  - any three consecutive failures stop it too, which covers a provider whose
        //    refusal is not phrased as one (Yahoo answers a burst with [AUTHENTICATIONFAILED]
        //    Invalid credentials on an account whose credentials are fine).
        //
        // The refusal is recorded on the SECONDARY backoff, never on the account's connect
        // cooldown: that map gates connectAccount, the health-check reconnect and the
        // poll-only tick, so arming it here would delay live sync recovery because a
        // best-effort prefetch was refused. Back off the background work to protect live
        // sync, not the reverse.
        // Prefetch is best-effort anyway. Bodies are fetched on demand when the message is
        // opened, and the next folder view re-runs this for whatever is still uncached.
        // A refusal, or a rejected AUTHENTICATE, stops the run at the first one AND arms the
        // backoff. Arming is what stops the next folder view from paying for the same
        // failures again: without it this loop is re-entered on every GET /messages and
        // spends another handful of logins before giving up. Yahoo's throttle arrives as
        // [AUTHENTICATIONFAILED] rather than a refusal (#474), so matching only the refusal
        // wording would leave exactly that case hammering, three logins per view.
        if (isConnectionRefusal(detail) || isAuthFailure(detail)) {
          // A refusal during a pool GROW already armed the ladder inside acquirePooledClient
          // and carries the mark; arming again here would climb two rungs per event.
          if (!err.secondaryBackoffArmed) this._noteSecondaryRefusal(account);
          console.log(`Body prefetch stopping for ${logAccount(account)}: provider is refusing connections`);
          return;
        }
        // Anything else is about the messages, not the connection (an expunged UID, a body
        // that will not parse). Stop the run so one bad stretch does not grind on, but arm
        // nothing: there is no reason to hold back the next folder view.
        if (++consecutiveErrors >= PREFETCH_MAX_CONSECUTIVE_ERRORS) {
          console.log(`Body prefetch stopping for ${logAccount(account)} after ${consecutiveErrors} consecutive errors`);
          return;
        }
        continue;
      }
      consecutiveErrors = 0;
    }
  }

  // Uses a fresh connection to avoid lock contention with sync connection.
  // Auto-retries once on transient connection errors (stale pool connection, NAT
  // timeout, half-open TCP, etc.) so a single click is enough in all common cases.
  // `background`: a prefetch nobody is waiting on, which leaves the pool's last idle session to
  // the user (see acquirePooledClient).
  async fetchMessageBody(account, uid, folder, { background = false } = {}) {
    // While the provider is refusing secondary logins, a body click can only succeed over a
    // session that already exists. If the pool holds an idle client, use it (no new LOGIN);
    // otherwise fail fast with a typed error the route turns into a clear 503, instead of
    // paying one refused login now and one more on the fresh-login retry (#474: this is the
    // red raw-error box the reporter screenshotted). The wording deliberately does not
    // match isConnectionRefusal, so surfacing it can never re-arm the backoff it reports.
    const blocked = this._secondaryConnectBlocked(account.id);
    if (blocked && !hasIdlePooledClient(connectionPools, account.id)) {
      const gateErr = new Error('Mail server is limiting connections for this account');
      gateErr.providerRefusing = true;
      gateErr.retryAfterMs = Math.max(0, blocked.until - Date.now());
      throw gateErr;
    }
    // Inner fetch — called up to twice. `acquire` selects how the connection is obtained:
    // the first attempt uses the pool (withFreshClient); the retry uses a genuinely fresh
    // login (withFreshLogin) so a frozen/half-open pooled connection can't hang or return
    // a blank body for recently-arrived mail.
    const doFetch = (acquire) => acquire(account, async (client) => {
      let html = null;
      let text = null;
      let attachments;
      // False when a cid: reference is left in the HTML because its image's bytes did not arrive,
      // so a later view should fetch again; a reference no part answers, or one over the repeat
      // budget, stays whatever happens and leaves this true (utils/cidRefs.js, #595).
      let cidsComplete = true;
      // Parts embedded into the HTML as <img src> data: URIs, which a forward of this body or a
      // reopened draft carries inline (embedInlineDataImages) and need not attach.
      let inlineParts = [];
      // Always address by UID string with uid:true option — direct UID FETCH avoids
      // the two-step SEARCH+FETCH path that object-range syntax triggers, which can
      // silently return nothing on stale connections or when a server-side search
      // quota is hit.
      const uidStr = String(uid);

      const lock = await client.getMailboxLock(folder);
      try {
        let structure = null;
        const prefetched = new Map(); // part number -> Buffer

        if (!providerProfile(account).speculativeFetch) {
          // Known to reject speculative part requests (e.g. Gmail, Yahoo) —
          // go straight to two-step to avoid a guaranteed server error.
          for await (const msg of client.fetch(uidStr, { uid: true, bodyStructure: true }, { uid: true })) {
            structure = msg.bodyStructure;
          }
        } else {
          // Try one round-trip: structure + common part numbers together.
          // Most servers silently return absent parts as empty, but fall back to
          // two-step for any unknown provider that rejects speculative requests.
          try {
            for await (const msg of client.fetch(
              uidStr,
              { uid: true, bodyStructure: true, bodyParts: BODY_PREFETCH_PARTS },
              { uid: true }
            )) {
              structure = msg.bodyStructure;
              if (msg.bodyParts) {
                for (const [k, v] of msg.bodyParts) {
                  if (v != null && v.length > 0) prefetched.set(k, v);
                }
              }
            }
          } catch {
            structure = null;
          }
          // Refused (NO/BAD, thrown above), or answered OK with no message or no structure at all:
          // a gateway such as DavMail drops the whole message when one guessed part does not exist
          // (#935). The guess is then the problem, not the connection, and a fresh login would make
          // it again, so ask for the structure alone and fetch only the parts it names.
          if (!structure) {
            prefetched.clear();
            for await (const msg of client.fetch(uidStr, { uid: true, bodyStructure: true }, { uid: true })) {
              structure = msg.bodyStructure;
            }
          }
        }

        if (!structure) {
          // Throw a transient error so the outer retry logic gets a fresh connection
          // before giving up — an empty UID FETCH response often means a stale or
          // half-open pool connection, not a missing message.
          throw new Error('Command failed');
        }

        const results = { textParts: [], attachments: [], inlineImages: [], calendarParts: [] };
        walkStructure(structure, results);

        // Handle single-part root node (no childNodes, type is the content type)
        if (results.textParts.length === 0 && bodyFallbackApplies(results)) {
          const rootType = (structure.type || '').toLowerCase();
          results.textParts.push({
            part: structure.part || '1',
            type: (rootType === 'text/html' || rootType === 'text/plain' || rootType === 'application/xhtml+xml') ? 'text/html' : 'text/plain',
            encoding: structure.encoding || '',
            charset: structure.parameters?.charset || 'utf-8',
            bytes: structure.size,
          });
        }

        attachments = results.attachments;

        // Calendar parts are only fetched when the message has no ordinary body —
        // a multipart/alternative invite keeps its normal text/html rendering.
        const calendarParts = results.textParts.length === 0 ? results.calendarParts : [];

        // Fetch any calendar/image parts not already obtained from the speculative fetch. Text
        // parts are not batched first: each is fetched on its own below whatever happens, so
        // batching them too cost one more command for nothing on every message a two-step
        // provider (Gmail, Yahoo) opened (#677).
        const inlineImages = results.inlineImages || [];
        const fetchBatch = async (parts) => {
          const needed = [...new Set(parts)].filter(p => !prefetched.has(p));
          if (needed.length === 0) return;
          for await (const msg of client.fetch(uidStr, { uid: true, bodyParts: needed }, { uid: true })) {
            if (msg.bodyParts) {
              for (const [k, v] of msg.bodyParts) {
                if (v != null) prefetched.set(k, v);
              }
            }
          }
        };
        await fetchBatch([...calendarParts.map(p => p.part), ...inlineImages.map(p => p.part)]);

        // Per-part individual fetch for text parts. Some IMAP servers return a
        // non-empty but malformed text payload for speculative/batched sibling
        // requests while BODY[2.1] alone is correct; accepting the batched value
        // leaks MIME boundaries and quoted-printable fragments into the UI. Do
        // this even when speculative fetch already returned the part, so the
        // direct text result overwrites any malformed batched value. Inline
        // images keep the batched value because they are binary and are not
        // parsed as HTML.
        for (const part of results.textParts) {
          try {
            for await (const msg of client.fetch(uidStr, { uid: true, bodyParts: [part.part] }, { uid: true })) {
              const v = msg.bodyParts?.get(part.part);
              if (v && v.length > 0) prefetched.set(part.part, v);
            }
          } catch { /* don't let a single part failure block others */ }
        }
        // A text part its own fetch did not bring falls back to the batched value, as it did when
        // the batch ran first: the same request, taken only for the parts still missing. A part
        // the structure says is empty (an empty alternative) is not fetched again for nothing.
        const fetchable = results.textParts.filter(p => p.bytes !== 0);
        const unanswered = fetchable.filter(p => !prefetched.has(p.part));
        if (unanswered.length > 0) {
          const all = [...new Set(fetchable.map(p => p.part))];
          try {
            for await (const msg of client.fetch(uidStr, { uid: true, bodyParts: all }, { uid: true })) {
              for (const p of unanswered) {
                const v = msg.bodyParts?.get(p.part);
                if (v != null && !prefetched.has(p.part)) prefetched.set(p.part, v);
              }
            }
          } catch (err) {
            // A body is never returned with a part missing that a fetch could still bring: it would
            // be stored that way and shown so for good (an HTML email as its plain text). The open
            // fails as the batch failing first made it fail, and the retry over a fresh login
            // fetches the whole body (a dropped socket).
            if (fetchable.some(p => !prefetched.has(p.part))) throw err;
          }
        }

        for (const part of results.textParts) {
          const buf = prefetched.get(part.part);
          if (!buf) continue;
          const decoded = decodeBody(buf, part.encoding, part.charset);
          if (part.type === 'text/html' && !html) html = decoded;
          else if (part.type === 'text/plain' && !text) text = decoded;
        }

        // Calendar-only message (e.g. an Outlook forwarded meeting request):
        // render a readable invite card instead of raw VCALENDAR source. The
        // html rides the normal sanitizer path like any email HTML. Calendar
        // data with no renderable VEVENT is shown raw rather than as nothing.
        if (!html && !text && calendarParts.length) {
          for (const part of calendarParts) {
            const buf = prefetched.get(part.part);
            if (!buf) continue;
            const decoded = decodeBody(buf, part.encoding, part.charset);
            const invite = renderCalendarInvite(decoded);
            if (invite) { html = invite.html; text = invite.text; break; }
            if (!text) text = decoded;
          }
        }

        // Images filed as attachments that the HTML shows after all (#640). Their
        // bytes are fetched only now, once the HTML is known to reference them, and
        // so are the MIME headers of related images whose Content-Location the
        // structure did not carry.
        const unlocated = html ? (results.imageCandidates || []).filter(c => c.needsLocation) : [];
        if (unlocated.length > 0) {
          try {
            for await (const msg of client.fetch(uidStr, { uid: true, bodyParts: unlocated.map(c => `${c.part}.MIME`) }, { uid: true })) {
              for (const c of unlocated) {
                const location = contentLocationFromMimeHeader(msg.bodyParts?.get(`${c.part}.mime`) || msg.bodyParts?.get(`${c.part}.MIME`));
                if (location) c.names.unshift(location);
              }
            }
          } catch { /* matched by file name alone */ }
        }
        html = adoptReferencedImages(results, html);
        const adoptedParts = [...new Set(inlineImages.map(p => p.part))].filter(p => !prefetched.has(p));
        if (adoptedParts.length > 0) {
          try {
            for await (const msg of client.fetch(uidStr, { uid: true, bodyParts: adoptedParts }, { uid: true })) {
              if (msg.bodyParts) {
                for (const [k, v] of msg.bodyParts) {
                  if (v != null) prefetched.set(k, v);
                }
              }
            }
          } catch { /* their references stay cid: and the body is not marked settled */ }
        }

        // Inline images normally keep the batched value for performance. Retry
        // only the suspicious ones: some servers return a text/html sibling for
        // an image part in a multi-part batch, producing data:image URLs that
        // contain escaped HTML/QP text and leak quoted-message garbage.
        for (const part of inlineImages) {
          const existing = prefetched.get(part.part);
          // A quoted-printable image reads like QP text; its magic number shows it is an image.
          if (!looksLikeTextPayload(existing) || sniffedImageType(existing, part.encoding)) continue;
          try {
            for await (const msg of client.fetch(uidStr, { uid: true, bodyParts: [part.part] }, { uid: true })) {
              const v = msg.bodyParts?.get(part.part);
              if (v && v.length > 0) prefetched.set(part.part, v);
            }
          } catch { /* keep the batched value if the direct retry fails */ }
        }

        // Before Step 3, which replaces the cid: references this looks for.
        listUnreferencedInlineImages(results, html);

        // Step 3: replace cid: references in HTML with data: URIs so inline
        // images render inside the sandboxed srcdoc iframe
        if (html && inlineImages.length > 0) {
          const embedded = new Set();
          // Content-IDs embedded at an <img src>: the only images embedInlineDataImages carries
          // into a forward or a saved draft. One shown only as a background stays to be attached.
          const embeddedAsImg = new Set();
          const imgSrcOffsets = new Set();
          scanCidImageUrls(html, (cid, offset, isImgSrc) => { if (isImgSrc) imgSrcOffsets.add(offset); });
          const dataUris = new Map();
          // The image whose bytes each Content-ID in dataUris carries.
          const owners = new Map();
          const missingImages = new Set();
          // Parts named like images whose bytes are not one (an HTML page, an SVG, a PDF): files.
          const notImages = [];
          for (const img of inlineImages) {
            if (!img.cid) continue;
            const key = img.cid.toLowerCase();
            if (dataUris.has(key)) continue;
            const buf = prefetched.get(img.part);
            if (!buf) { missingImages.add(key); continue; }
            const sniffed = buf.length ? sniffedImageType(buf, img.encoding) : '';
            const type = img.sniff ? sniffed : img.type;
            if (!type) { notImages.push(img); continue; }
            // Text where an image should be, still so once the part was fetched on its own above:
            // what the server holds, so the body is not fetched again for it. An image's magic
            // number overrules the text check, which quoted-printable bytes always meet.
            if (!sniffed && looksLikeTextPayload(buf)) continue;
            const enc = (img.encoding || '').toLowerCase();
            // The image's own bytes: quoted-printable decoded first, never its encoded text.
            const b64 = enc === 'base64'
              ? buf.toString('ascii').replace(/\s/g, '')
              : decodeAttachmentBuffer(buf, enc).toString('base64');
            dataUris.set(key, `data:${type};base64,${b64}`);
            owners.set(key, img);
          }
          // One listed already stays so; an inline part the HTML names is listed again.
          for (const img of notImages) {
            if (img.listed || img.delist || results.attachments.some(att => att.part === img.part)) continue;
            results.attachments.push({ part: img.part, filename: img.filename || 'attachment', type: img.rawType || 'application/octet-stream', encoding: img.encoding, size: img.size, disposition: img.disposition });
          }
          // A related part named like an image leaves the list now its bytes show it is one.
          const sniffedDelisted = new Set([...owners.values()].filter(img => img.delist).map(img => img.delist));
          for (let i = results.attachments.length - 1; i >= 0; i--) {
            if (sniffedDelisted.has(results.attachments[i])) results.attachments.splice(i, 1);
          }
          if (dataUris.size > 0) {
            let repeatBudget = INLINE_IMAGE_REPEAT_BUDGET;
            let overBudget = 0;
            // Content-IDs, types and base64 text all come from the sender, so none of them
            // become regex or replacement-string syntax, and a single pass never rescans an
            // image it has inserted.
            const match = cidMatcher(key => dataUris.has(key));
            html = html.replace(CID_REFERENCE_RE, (ref, cid, offset) => {
              const key = match(cid);
              if (!key) return ref;
              const dataUri = dataUris.get(key);
              if (embedded.has(key)) {
                if (dataUri.length > repeatBudget) { overBudget++; return ref; }
                repeatBudget -= dataUri.length;
              }
              embedded.add(key);
              if (imgSrcOffsets.has(offset)) embeddedAsImg.add(key);
              return dataUri;
            });
            if (overBudget > 0) {
              console.warn(`fetchMessageBody: uid=${uid} folder=${folder} account=${logAccount(account)}: left ${overBudget} repeated inline image reference(s) as cid:, past the ${INLINE_IMAGE_REPEAT_BUDGET / (1024 * 1024)} MB repeat budget`);
            }
          }
          if (missingImages.size > 0) {
            const match = cidMatcher(key => missingImages.has(key));
            for (const [, cid] of html.matchAll(CID_REFERENCE_RE)) {
              if (match(cid)) { cidsComplete = false; break; }
            }
          }
          const shown = [...owners].filter(([key]) => embeddedAsImg.has(key)).map(([, img]) => img);
          inlineParts = [...new Set(shown.map(img => img.part))];
          // An attached file the HTML also shows (adoptReferencedImages) stays listed, marked so.
          for (const img of shown) if (img.listed) img.listed.shownInline = true;
        }
      } finally {
        lock.release();
      }

      // Some malformed emails include NUL bytes that PostgreSQL rejects in text
      // columns. Strip them once here so all callers are safe.
      return { html: sanitizeStr(html), text: sanitizeStr(text), attachments, cidsComplete, inlineParts };
    });

    // Providers flagged preferFreshBodyFetch (e.g. PurelyMail) skip the shared pool on the
    // FIRST attempt too: a brand-new login avoids both contending with flag writes on the
    // size-2 pool and inheriting a frozen/half-open pooled session view that would hang the
    // fetch until the hand-out NOOP or POOL_STALL_TIMEOUT_MS closed it. Other providers keep
    // pool-first for TLS reuse.
    const firstAcquire = providerProfile(account).preferFreshBodyFetch
      ? withFreshLogin
      : (acct, fn) => withFreshClient(acct, fn, { background });
    try {
      return await doFetch(firstAcquire);
    } catch (firstErr) {
      const detail = extractImapError(firstErr);
      // Retry once on any transient connection-level error (dead pool connection,
      // half-open TCP, NAT expiry, the pool's stall timeout, socket reset, or an empty
      // UID FETCH from a frozen mailbox view). withFreshClient already evicted the bad pooled
      // connection; the retry then goes through a BRAND-NEW login (withFreshLogin) rather
      // than the pool, so a second frozen/dead pooled connection can't hang or blank it.
      // Server-side rejections (auth, permission, unknown mailbox) fail again and propagate.
      const isTransient = (
        detail === 'Command failed' ||
        /Command canceled/i.test(detail) ||
        /ECONNRESET/.test(detail) ||
        /socket hang up/i.test(detail) ||
        /ETIMEDOUT/.test(detail) ||
        /timed out/i.test(detail) ||
        /EPIPE/.test(detail)
      );
      if (isTransient) {
        // No fresh-login retry while the secondary backoff is armed. The entry gate lets a
        // call through during a refusal window only so it can REUSE an idle pooled session;
        // retrying over a brand-new LOGIN is exactly the doomed request the gate exists to
        // prevent, and it bypassed the gate entirely (review of d3597f5 rated this above
        // the acquire race). Rethrow instead; the route maps refusals to the friendly 503.
        if (this._secondaryConnectBlocked(account.id)) {
          const wrapped = new Error(detail);
          wrapped.imapError = true;
          if (firstErr.poolExhausted) wrapped.poolExhausted = true;
          throw wrapped;
        }
        try {
          return await doFetch(withFreshLogin);
        } catch (retryErr) {
          const retryDetail = extractImapError(retryErr);
          // 'Command failed' on the retry means the UID FETCH returned nothing both
          // times — the message may not exist on the server (deleted, UID mismatch).
          // Return null gracefully rather than surfacing a confusing error to the UI.
          if (retryDetail === 'Command failed') {
            console.warn(`fetchMessageBody: uid=${uid} folder=${folder} account=${logAccount(account)} — no body after retry; message may be missing on server`);
            return { html: null, text: null, attachments: [] };
          }
          const wrapped = new Error(retryDetail);
          wrapped.imapError = true;
          if (retryErr.poolExhausted) wrapped.poolExhausted = true;
          throw wrapped;
        }
      }
      const wrapped = new Error(detail);
      wrapped.imapError = true;
      // Wrapping in a fresh Error dropped this flag, so the route's "account is busy" 503
      // never fired for body fetches and a pool timeout surfaced as a generic 500. Found in
      // review; pre-existing, but poolSize 1 providers make it the common case.
      if (firstErr.poolExhausted) wrapped.poolExhausted = true;
      throw wrapped;
    }
  }

  // Full RFC 822 source, for the .eml download (#381). Pool client like fetchHeaders;
  // imapflow buffers the source the same way attachment fetches buffer their part.
  // Returns a Buffer, or null when the server has nothing for the UID.
  async fetchRawMessage(account, uid, folder) {
    return withFreshClient(account, async (client) => {
      const lock = await client.getMailboxLock(folder);
      try {
        for await (const msg of client.fetch(String(uid), { uid: true, source: true }, { uid: true })) {
          if (msg.source) return Buffer.isBuffer(msg.source) ? msg.source : Buffer.from(msg.source);
        }
        return null;
      } finally {
        lock.release();
      }
    });
  }

  async fetchHeaders(account, uid, folder) {
    return withFreshClient(account, async (client) => {
      const lock = await client.getMailboxLock(folder);
      try {
        const uidStr = String(uid);
        let headers = '';

        for await (const msg of client.fetch(uidStr, { uid: true, headers: true }, { uid: true })) {
          if (msg.headers) headers = headersToRawString(msg.headers);
        }

        // Some providers return an empty HEADER.FIELDS response — fall back to the
        // leading bytes of the raw message, which always include the header block.
        if (!headers.trim()) {
          for await (const msg of client.fetch(uidStr, { uid: true, source: { start: 0, maxLength: 65536 } }, { uid: true })) {
            if (msg.source) {
              const raw = Buffer.isBuffer(msg.source) ? msg.source.toString('utf8') : String(msg.source);
              const sep = raw.search(/\r?\n\r?\n/);
              headers = sep >= 0 ? raw.slice(0, sep) : raw;
              break;
            }
          }
        }

        return headers;
      } finally {
        lock.release();
      }
    });
  }

  async fetchAttachment(account, uid, folder, partNum) {
    return withFreshClient(account, async (client) => {
      const lock = await client.getMailboxLock(folder);
      try {
        let buffer = null;
        const uidStr = String(uid);

        for await (const msg of client.fetch(uidStr, { uid: true, bodyStructure: true, bodyParts: [partNum] }, { uid: true })) {
          let encoding = 'base64';
          if (msg.bodyStructure) {
            const r = { textParts: [], attachments: [] };
            walkStructure(msg.bodyStructure, r);
            // Inline images the body never shows are listed at body time, not by this walk.
            const att = r.attachments.find(a => a.part === partNum) || findPart(msg.bodyStructure, partNum);
            if (att?.encoding) encoding = att.encoding;
          }
          const buf = msg.bodyParts?.get(partNum);
          if (buf) {
            buffer = decodeAttachmentBuffer(buf, encoding);
          }
        }
        return buffer;
      } finally {
        lock.release();
      }
    });
  }

  // Fetch multiple attachment parts in a single IMAP round trip.
  // parts: array of { part, encoding } (metadata from messages.attachments).
  // Returns Map<partNum, Buffer> — missing or empty parts are omitted.
  async fetchMultipleAttachments(account, uid, folder, parts) {
    return withFreshClient(account, async (client) => {
      const lock = await client.getMailboxLock(folder);
      try {
        const uidStr = String(uid);
        const partNums = parts.map(p => p.part);
        const buffers = new Map();

        for await (const msg of client.fetch(
          uidStr,
          { uid: true, bodyStructure: true, bodyParts: partNums },
          { uid: true }
        )) {
          // Build a live encoding map from BODYSTRUCTURE (more reliable than stored metadata)
          const liveEncodings = new Map();
          if (msg.bodyStructure) {
            const r = { textParts: [], attachments: [] };
            walkStructure(msg.bodyStructure, r);
            for (const att of r.attachments) liveEncodings.set(att.part, att.encoding);
          }

          if (msg.bodyParts) {
            for (const [partNum, buf] of msg.bodyParts) {
              if (!buf || buf.length === 0) continue;
              const inputPart = parts.find(p => p.part === partNum);
              const encoding = liveEncodings.get(partNum) || inputPart?.encoding || 'base64';
              buffers.set(partNum, decodeAttachmentBuffer(buf, encoding));
            }
          }
        }

        return buffers;
      } finally {
        lock.release();
      }
    });
  }

  async setFlag(account, uid, folder, flag, value) {
    // Serialized per account. Review found a cross-call inversion: call A's persistent
    // STORE could be granted its lock just before the 5s deadline, linger on the wire
    // while the fallback also stored, and land AFTER a newer call B stored the opposite
    // value, silently restoring the old state (a toggle, or _reconcileFlagPushes replaying
    // an older op). Two flag operations for one account never overlap now, so a stale
    // STORE cannot outlive a newer one. Waiters are short: the inner attempt is bounded.
    const prev = this._flagOpChains.get(account.id) || Promise.resolve();
    const run = prev.catch(() => {}).then(() => this._setFlagInner(account, uid, folder, flag, value));
    this._flagOpChains.set(account.id, run);
    try {
      return await run;
    } finally {
      if (this._flagOpChains.get(account.id) === run) this._flagOpChains.delete(account.id);
    }
  }

  async _setFlagInner(account, uid, folder, flag, value) {
    console.log(`setFlag: uid=${uid} folder=${folder} flag=${flag} value=${value}`);

    // Attempt 0: the persistent IDLE connection, the way Thunderbird stores flags: DONE,
    // STORE on the same session, re-IDLE (ImapFlow breaks and resumes IDLE around any
    // command on its own). A flag change then costs ZERO extra logins, which is what a
    // session-limited provider needs: #474's logs show an open tab retrying one mark-read
    // into a fresh refused LOGIN every few seconds, keeping Yahoo's refusal alive forever.
    //
    // Deliberately narrow:
    //  - INBOX only. The push connection's selected mailbox is INBOX; selecting another
    //    folder here would silence its EXISTS events for that window.
    //  - Bounded, and a timeout falls through to the pool path rather than hanging the
    //    user's click behind a long-running sync that holds the mailbox lock. The attempt
    //    keeps running detached; if its lock arrives after we gave up, it releases
    //    immediately and stores nothing, so the lock cannot leak.
    //  - Failure here never tears the persistent client down. A failed STORE is not
    //    evidence the session is dead, and the health check owns that decision.
    if (folder === 'INBOX') {
      const client = this.connections.get(account.id);
      if (client && client.usable !== false) {
        let expired = false;
        const attempt = (async () => {
          // acquireTimeout: ImapFlow splices a timed-out waiter OUT of its lock queue and
          // rejects. Without it, every attempt that hit the 5s race left a waiter queued
          // forever on a client whose lock never settles (half-open socket): review's
          // finding 1. The expired flag below still covers a lock granted late by a fake
          // or a race inside the same tick.
          const lock = await client.getMailboxLock('INBOX', { acquireTimeout: 4500 });
          if (expired) { lock.release(); throw new Error('persistent flag store timed out'); }
          try {
            // This session has been open since connect, and on Yahoo its view of INBOX stays
            // frozen until a command lets the server catch it up: a STORE naming mail that
            // arrived since then answers OK and changes nothing. A failed refresh falls
            // through to the pool path. Re-checked after it, because a late STORE landing
            // after the pool path's is the inversion described at setFlag.
            await refreshSelectedMailbox(client);
            if (expired) throw new Error('persistent flag store timed out');
            const applied = value
              ? await client.messageFlagsAdd(String(uid), [flag], { uid: true })
              : await client.messageFlagsRemove(String(uid), [flag], { uid: true });
            if (applied === false) throw new Error('server did not apply flag on persistent session');
          } finally { lock.release(); }
        })();
        attempt.catch(() => {}); // detached after a timeout; never an unhandled rejection
        try {
          await raceTimeout(attempt, 5000, 'Persistent flag store');
          logger.debug(`setFlag success (persistent): uid=${uid} ${flag}=${value}`);
          return;
        } catch (err) {
          // Mark the detached attempt dead BEFORE falling through: its late-arriving lock
          // must release-and-exit, not store a flag the pool path is about to store again.
          expired = true;
          logger.debug(`setFlag persistent attempt failed, using pool: ${extractImapError(err)}`);
        }
      }
    }

    // While the provider is refusing secondary logins and no session can serve this without
    // opening one, fail fast and typed instead of paying two doomed LOGINs (the pool attempt
    // plus its fresh retry). Same contract as fetchMessageBody's gate.
    if (this._secondaryConnectBlocked(account.id) && !hasIdlePooledClient(connectionPools, account.id)) {
      const gateErr = new Error('Mail server is limiting connections for this account');
      gateErr.providerRefusing = true;
      throw gateErr;
    }

    // Up to 2 attempts. ImapFlow returns false when the server did NOT apply the flag —
    // typically a stale/half-open pooled connection whose SELECT view is missing the UID.
    // Throwing on false makes withFreshClient evict that client from the pool, so the
    // retry acquires a fresh connection (this is exactly why marking a message
    // individually a moment later succeeds). Re-applying a flag is idempotent, so the
    // retry is safe. Surfacing the final failure keeps callers such as bulk-read from
    // reporting success while the DB read/flag state silently drifts from the server —
    // which a later flag-sync would then revert, leaving the message unexpectedly unread.
    let lastErr = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        await withFreshClient(account, async (client) => {
          const lock = await client.getMailboxLock(folder);
          try {
            const flagResult = value
              ? await client.messageFlagsAdd(String(uid), [flag], { uid: true })
              : await client.messageFlagsRemove(String(uid), [flag], { uid: true });
            if (flagResult === false) {
              throw new Error(`server did not apply ${flag}=${value} for uid=${uid} (no matching message)`);
            }
            logger.debug(`setFlag success: uid=${uid} ${flag}=${value}`);
          } finally {
            lock.release();
          }
        });
        return; // applied
      } catch (err) {
        lastErr = err;
        if (attempt < 2) await new Promise(r => setTimeout(r, 400));
      }
    }
    console.error(`setFlag failed after retry: uid=${uid} ${flag}=${value}:`, lastErr ? extractImapError(lastErr) : 'unknown');
    throw lastErr;
  }

  // Ensure a mailbox exists, returning { path, created }: `path` is the real server path
  // the mailbox has under this account's personal namespace (e.g. 'INBOX.Todo' on a
  // prefixed server), `created` is true only when THIS call made it. The "create missing
  // folders" action reports both so the settings UI can show the real path and whether it
  // pre-existed. Namespace/delimiter/already-exists handling lives in ensureMailbox.
  async ensureFolder(account, path, opts = {}) {
    return withFreshClient(account, (client) => ensureMailbox(client, path, opts));
  }

  async moveMessageGetNewUid(account, uid, fromFolder, toFolder) {
    try {
      return await withFreshClient(account, client => moveOneUid(client, uid, fromFolder, toFolder));
    } catch (err) {
      console.error(`moveMessageGetNewUid failed: uid=${uid}:`, err.message);
      throw err;
    }
  }

  async deleteFolder(account, path) {
    return withFreshClient(account, async (client) => {
      // If the pool connection has this folder selected, switch to INBOX first
      if ((client.mailbox?.path || '').toLowerCase() === path.toLowerCase()) {
        const lock = await client.getMailboxLock('INBOX');
        lock.release();
      }
      await client.mailboxDelete(path);
    });
  }

  async renameFolder(account, oldPath, newPath) {
    // The guard below cannot deselect INBOX, and the UI never offers renaming it.
    if (oldPath.toUpperCase() === 'INBOX') throw new Error('INBOX cannot be renamed');
    return withFreshClient(account, async (client) => {
      // imapflow sends CLOSE before RENAME when this folder is selected, and CLOSE expunges
      // every message flagged \Deleted, including mail another client only flagged. Selecting
      // INBOX closes the folder without expunging, as in deleteFolder.
      if ((client.mailbox?.path || '').toLowerCase() === oldPath.toLowerCase()) {
        const lock = await client.getMailboxLock('INBOX');
        lock.release();
      }
      await client.mailboxRename(oldPath, newPath);
    });
  }

  async emptyFolder(account, folder) {
    return withFreshClient(account, async (client) => {
      const lock = await client.getMailboxLock(folder);
      try {
        if (!client.mailbox || client.mailbox.exists === 0) return;
        await this._deleteAllInFolder(client, folder);
      } catch (err) {
        const msg = (err.message || '').toLowerCase();
        // Non-fatal if folder is already empty or server reports no messages
        if (!msg.includes('no messages') && !msg.includes('empty') && !msg.includes('nothing')) throw err;
      } finally {
        lock.release();
      }
    });
  }

  // Apply a whole-folder IMAP write to every matching message in the currently-locked
  // folder, in UID-addressed chunks with a one-shot retry per chunk. A single command over
  // the whole folder (messageDelete('1:*') / messageFlagsAdd('1:*', ...)) gets throttled or
  // times out on some providers on a large folder (observed failing on a 4k+ message Trash,
  // then succeeding on a manual retry), so batch it and confirm each chunk. UID addressing
  // keeps a concurrent EXPUNGE from shifting a sequence range under us. `searchQuery` selects
  // the messages; `apply(client, range)` runs the IMAP command for a UID range and returns
  // imapflow's truthy/false result. Returns the count processed; throws (with progress) if a
  // chunk cannot be confirmed.
  async _chunkedFolderOp(client, folder, searchQuery, apply, { label = 'operation', chunkSize = 500, retryBackoffMs = 500, skipUids } = {}) {
    let uids = await client.search(searchQuery, { uid: true });
    if (uids && skipUids?.size) uids = uids.filter(uid => !skipUids.has(uid));
    if (!uids || uids.length === 0) return 0;
    let done = 0;
    for (let i = 0; i < uids.length; i += chunkSize) {
      const chunk = uids.slice(i, i + chunkSize);
      const range = chunk.join(',');
      let ok = false;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          ok = await apply(client, range);
        } catch (err) {
          if (attempt === 1) throw err; // exhausted the retry — surface the real error
          ok = false;
        }
        if (ok) break;
        if (attempt === 0 && retryBackoffMs > 0) await new Promise(r => setTimeout(r, retryBackoffMs));
      }
      if (!ok) {
        throw new Error(`${label} could not be confirmed for ${folder} after ${done}/${uids.length} messages`);
      }
      done += chunk.length;
    }
    return done;
  }

  // Delete every message in the locked folder, chunked (see _chunkedFolderOp). The caller
  // leaves the DB rows in place on throw so the next sync reconciles.
  async _deleteAllInFolder(client, folder, opts = {}) {
    return this._chunkedFolderOp(
      client, folder, { all: true },
      // On a server whose UID EXPUNGE cannot be trusted, each chunk is checked (see expungeUids).
      (c, range) => (c.mfUntrustedUidExpunge ? expungeUids(c, range) : c.messageDelete(range, { uid: true })),
      { label: 'messageDelete', ...opts },
    );
  }

  // Add \Seen to every unread message in the locked folder, chunked (see _chunkedFolderOp).
  // Searching UNSEEN only touches what needs changing (idempotent, and a no-op on an
  // already-read folder). `uidCeiling` leaves out mail that arrived after the user asked.
  async _markSeenInFolder(client, folder, { uidCeiling, ...opts } = {}) {
    return this._chunkedFolderOp(
      client, folder, uidCeiling ? { seen: false, uid: `1:${uidCeiling}` } : { seen: false },
      (c, range) => c.messageFlagsAdd(range, ['\\Seen'], { uid: true }),
      { label: 'messageFlagsAdd', ...opts },
    );
  }

  // `uidCeiling` is the highest uid the user's Mark all read covered (the route's DB update):
  // mail that arrives while this runs, or before a retry, stays unread.
  async markAllReadImap(account, folder, { uidCeiling } = {}) {
    // While this runs, the integrity pass leaves the folder's read state alone (see its repair).
    // That includes the retries: a write given up on leaves the server unread, and the repair
    // then takes the folder back to unread, which is the server's state.
    const marking = `${account.id}\n${folder}`;
    this._markingAllRead.set(marking, (this._markingAllRead.get(marking) || 0) + 1);
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          return await withFreshClient(account, async (client) => {
            const lock = await client.getMailboxLock(folder);
            try {
              if (!client.mailbox || client.mailbox.exists === 0) return;
              // The route marked every row read, so a row unread now was marked unread since, or is
              // new mail: leave it unread on the server too. Read at each attempt, since a retry
              // comes up to 35 s later.
              const unread = await query(
                'SELECT uid FROM messages WHERE account_id = $1 AND folder = $2 AND is_read = false',
                [account.id, folder]);
              const skipUids = new Set((unread?.rows || []).map(r => Number(r.uid)));
              // Chunked so a single STORE +FLAGS \Seen over a large folder can't get throttled
              // into a whole-operation failure.
              await this._markSeenInFolder(client, folder, { uidCeiling, skipUids });
            } finally {
              lock.release();
            }
          });
        } catch (err) {
          const wait = this._markAllReadRetryMs[attempt];
          // A dropped connection or a throttled STORE used to be the end of it: the DB said read,
          // the server unread, and the next pass put the folder back to unread.
          if (wait === undefined) throw err;
          console.warn(`markAllRead IMAP warning for ${folder}, retrying:`, err.message);
          await new Promise(resolve => setTimeout(resolve, wait));
        }
      }
    } finally {
      const left = (this._markingAllRead.get(marking) || 1) - 1;
      if (left > 0) this._markingAllRead.set(marking, left); else this._markingAllRead.delete(marking);
    }
  }

  async moveMessage(account, uid, fromFolder, toFolder) {
    try {
      return await withFreshClient(account, client => moveOneUid(client, uid, fromFolder, toFolder));
    } catch (err) {
      console.error(`moveMessage failed: uid=${uid}:`, err.message);
      throw err;
    }
  }

  // With expectRow, a row of the messages table, the uid is deleted only if its server copy is
  // that row's message (see isRowsMessage) and, for a row with no Message-ID, no other message in
  // the folder matches the row as well (see hasOtherMatch); with expectMessageId, only if the copy
  // carries that Message-ID. Either is checked under the same mailbox lock. A uid names a place in the folder,
  // so one read from a stale row, or looked up in the wrong account, would otherwise expunge
  // whatever sits there. Resolves false, having deleted nothing, when it does not match, and true
  // when nothing holds the uid any more, which is where a delete would have left it.
  async permanentDeleteMessage(account, uid, folder, { expectMessageId, expectRow, expectUidValidity } = {}) {
    const expected = expectRow ?? (expectMessageId === undefined ? undefined : { message_id: expectMessageId });
    return withFreshClient(account, async (client) => {
      const lock = await client.getMailboxLock(folder);
      try {
        if (expectUidValidity != null && String(client.mailbox?.uidValidity) !== String(expectUidValidity)) return false;
        if (expected) {
          let copy = null;
          // An unsolicited FETCH (a flag change) carries no envelope and must not stand in for the copy.
          for await (const msg of client.fetch(String(uid), { uid: true, envelope: true, internalDate: true }, { uid: true })) {
            if (msg.uid === Number(uid) && msg.envelope) copy = msg;
          }
          if (!copy) return true;
          if (!isRowsMessage(expected, copy)) return false;
          if (!bareMessageId(expected.message_id) && await hasOtherMatch(client, expected, uid)) return false;
        }
        if (!(await expungeUids(client, String(uid)))) throw new Error('messageDelete returned false — server did not confirm deletion');
        return true;
      } finally {
        lock.release();
      }
    });
  }

  // Apply a label = COPY the message into the label folder, keeping the source copy.
  // Mirrors moveMessage's connection acquisition, folder lock, and error discipline,
  // but uses COPY (not MOVE) so the source row stays put and the label becomes a
  // sibling row. On UIDPLUS the copyuid is known, so the destination sibling is
  // inserted immediately (label shows without waiting for a sync). Without UIDPLUS the
  // destination UID is unknown, so we pull the folder and let the next sync ingest the
  // copy as a sibling (the relocate-exemption keeps it from collapsing onto the
  // source) — the same non-UIDPLUS reliance the move path has. No _guardMoveUid is
  // needed: COPY leaves the source in place, so nothing looks like an orphan mid-flight.
  // Post-copy notification/re-evaluation is a plugin concern: the generic `afterLabelCopy`
  // hook lets the owning plugin (GTD) broadcast its refresh event and, on the deferred path,
  // reconcile once the sibling lands. copyMessage itself stays label-feature-agnostic.
  async copyMessage(accountId, uid, fromFolder, toFolder) {
    const accountResult = await query('SELECT * FROM email_accounts WHERE id = $1', [accountId]);
    const account = accountResult.rows[0];
    if (!account) throw new Error(`copyMessage: account ${accountId} not found`);

    let newUid = null;
    let copyUidValidity = null;
    try {
      await withFreshClient(account, async (client) => {
        const lock = await client.getMailboxLock(fromFolder);
        try {
          const result = await client.messageCopy(String(uid), toFolder, { uid: true });
          if (result === false) throw new Error('messageCopy returned false — server did not confirm copy');
          copyUidValidity = result?.uidValidity;
          if (result?.uidMap) newUid = result.uidMap.get(Number(uid)) || null;
        } finally {
          lock.release();
        }
      });
    } catch (err) {
      console.error(`copyMessage failed: uid=${uid}:`, err.message);
      throw err;
    }

    // Other sessions refetch on this hook without the initiating request's later refresh.
    // Persist a known sibling first so those sessions can already see the copy. Without
    // COPYUID, core starts one deferred reconciliation for the hook to observe.
    if (newUid != null) {
      await insertCopiedSibling(accountId, uid, fromFolder, toFolder, newUid)
        .then(id => id ?? requireCachedCopy(accountId, toFolder, newUid, copyUidValidity))
        .catch(error => rollbackCopiedMessageOnInsertFailure(this, account, toFolder, newUid, error, copyUidValidity));
    }
    // One post-copy pass serves core and any plugin observing the deferred sibling.
    const destinationSync = newUid == null
      ? this.syncFolderOnDemand(account, toFolder, { freshAfterActive: true })
      : null;
    destinationSync?.catch(err => console.warn(`Post-copy folder sync failed: ${err.message}`));
    await pluginRegistry.runHook('afterLabelCopy', { mgr: this.pluginFacade, account, toFolder, fromFolder, srcUid: uid, newUid, destinationSync });

    return newUid;
  }

  // Remove a single label = delete ONE folder's copy of the message, leaving the other
  // sibling rows intact. IMAP delete/expunge mechanics reuse permanentDeleteMessage (which
  // locks the folder and deletes that uid); the DB delete is scoped to that one folder's row.
  // If the IMAP delete throws, the DB row is left in place so the two never silently diverge.
  // Post-remove notification is a plugin concern (generic `afterLabelRemove` hook), so this
  // stays label-feature-agnostic.
  //
  // The uid is expunged only while its server copy is still the row's message (isRowsMessage): a
  // row left on a stale uid, by a move without UIDPLUS before #665 or a sync behind the server,
  // would otherwise remove whatever message holds that uid now. A uid with no row has nothing to
  // check against and is left alone. When the folder holds the refused row's message once under
  // another uid, that copy is removed instead (expungeMovedCopy). Otherwise the row is dropped and
  // its folder pulled, as a refused Delete forever is, since sync never corrects it, and the call
  // throws an error marked `copyChanged`.
  async removeMessageCopy(accountId, uid, folder) {
    const accountResult = await query('SELECT * FROM email_accounts WHERE id = $1', [accountId]);
    const account = accountResult.rows[0];
    if (!account) throw new Error(`removeMessageCopy: account ${accountId} not found`);

    const { rows: [row] } = await query(
      'SELECT message_id, date, subject, from_email, thread_key FROM messages WHERE account_id = $1 AND uid = $2 AND folder = $3',
      [accountId, uid, folder]
    );
    if (!row) return 0;
    if ((await this.permanentDeleteMessage(account, uid, folder, { expectRow: row })) === false) {
      // The folder may still hold the row's message under another uid. Removing that copy is
      // what was asked; otherwise the sync below files it again and the label comes back.
      let movedUid = null;
      try {
        movedUid = await this.expungeMovedCopy(account, folder, row, uid);
      } catch (err) {
        console.warn(`removeMessageCopy: looking up the ${folder} copy by Message-ID failed: ${err.message}`);
      }
      await deleteMessageCopyRow(accountId, uid, folder, account);
      if (movedUid != null) {
        // A sync may have filed the copy at its real uid meanwhile.
        await deleteMessageCopyRow(accountId, movedUid, folder, account);
        await pluginRegistry.runHook('afterLabelRemove', { mgr: this.pluginFacade, account, folder, uid: movedUid, threadKey: row.thread_key });
        return 1;
      }
      this.syncFolderOnDemand(account, folder)
        .catch(err => console.warn(`removeMessageCopy: sync of ${folder} failed: ${err.message}`));
      const err = new Error(`removeMessageCopy: uid ${uid} in ${folder} holds another message, so nothing was removed`);
      err.copyChanged = true;
      throw err;
    }
    const result = await deleteMessageCopyRow(accountId, uid, folder, account);
    // Removing a label copy changes label-feed data — let plugins broadcast their refresh.
    await pluginRegistry.runHook('afterLabelRemove', { mgr: this.pluginFacade, account, folder, uid, threadKey: row.thread_key });
    return result;
  }

  // A row whose uid holds another message (a sync behind the server, or a move without UIDPLUS
  // before #665) can still have its message in the folder under another uid. With exactly one
  // such copy, found by Message-ID and checked as permanentDeleteMessage checks one, it is
  // expunged under the same lock and its uid returned. Anything else deletes nothing and
  // returns null: no Message-ID, no copy, or two that could each be it.
  async expungeMovedCopy(account, folder, row, staleUid) {
    const mid = bareMessageId(row?.message_id);
    if (!mid) return null;
    return withFreshClient(account, async (client) => {
      const lock = await client.getMailboxLock(folder);
      try {
        // A header SEARCH matches substrings, so each hit is checked against the row.
        const found = await client.search({ header: { 'Message-ID': mid } }, { uid: true });
        if (!Array.isArray(found) || !found.length) return null;
        const matches = [];
        for await (const copy of client.fetch(found.join(','), { uid: true, envelope: true, internalDate: true }, { uid: true })) {
          if (copy.envelope && copy.uid !== Number(staleUid) && isRowsMessage(row, copy)) matches.push(copy.uid);
        }
        if (matches.length !== 1) return null;
        if (!(await expungeUids(client, String(matches[0])))) return null;
        return matches[0];
      } finally {
        lock.release();
      }
    });
  }

  // Move a batch of UIDs from one folder to another in a single IMAP command.
  // Returns { uidMap, succeeded, failed } where succeeded/failed are subsets of
  // the input uids array.
  //
  // When the server returns a uidMap (UIDPLUS), use it directly.
  // When no uidMap is returned (no UIDPLUS), attempt UID reconciliation via
  // destination UIDNEXT so the DB can store the correct new UIDs.
  // On command failure, verifies via UID SEARCH and confirms destination arrival
  // before trusting the source-absence result.
  async bulkMoveMessages(account, uids, fromFolder, toFolder) {
    if (!uids.length) return { uidMap: new Map(), succeeded: [], failed: [] };
    let destUidNextBefore = null;
    // Without UIDPLUS, the batch as the source held it just before the move (see moveOneUid).
    let before = null;

    try {
      const serverUidMap = await withFreshClient(account, async (client) => {
        let result;
        const lock = await client.getMailboxLock(fromFolder);
        try {
          // Read with fromFolder selected, so toFolder is not the selected mailbox, and before
          // the move, so what arrives from it on includes the batch.
          destUidNextBefore = await uidNextOf(client, toFolder);
          if (destUidNextBefore != null && !client.capabilities?.has('UIDPLUS')) {
            before = await fetchCopies(client, uids.map(String).join(','));
          }
          result = await moveUids(client, uids.map(String), toFolder);
        } finally {
          lock.release();
        }
        if (result === false) throw new Error('bulk messageMove returned false: the server did not confirm the move');
        return result?.uidMap?.size ? result.uidMap : null;
      });

      if (serverUidMap) {
        // #407 fix: report only what the server actually moved. A requested UID the server did
        // NOT move (absent from the UIDPLUS map) is a row our local DB believed lived at that UID
        // but the server no longer had there — a destructive op meeting stale identity (rapid
        // re-archive, a concurrent move, or a UIDVALIDITY shift). The old code reported every UID
        // as succeeded, which made callers delete the local source row for a message that was
        // never moved (a transient wrong-deletion) and silently defeated inboxRules' failure
        // guards. Returning it in `failed` leaves the local row for the next sync to reconcile.
        // `stale_mutation_uid` also measures how often this race actually fires.
        const succeeded = uids.filter(u => serverUidMap.has(Number(u)));
        const failed = uids.filter(u => !serverUidMap.has(Number(u)));
        if (failed.length) recordSyncSignal('stale_mutation_uid', { accountId: account.id, magnitude: failed.length });
        return { uidMap: serverUidMap, succeeded, failed };
      }

      // Move succeeded but the server returned no UIDPLUS map. Some servers (e.g. Dovecot/
      // PurelyMail) return an empty map precisely when the batch contains a stale UID — the #407
      // case — so reconcile by UID SEARCH rather than blindly claiming success, which would delete
      // local rows for messages that never moved and lose the destination UIDs of the ones that
      // did. `stale_mutation_uid` records the inferred stale count.
      const bySearch = await this._reconcileMoveBySearch(account, uids, fromFolder, toFolder, destUidNextBefore, before);
      if (bySearch.staleCount) {
        recordSyncSignal('stale_mutation_uid', { accountId: account.id, magnitude: bySearch.staleCount });
        // The stale UIDs are reported failed, and so is the rest of the batch when the source
        // could not be read before the move, so the caller leaves those rows untouched. The
        // genuinely-moved messages have already left the source (the server EXPUNGEd them, and the
        // persistent IDLE connection reconciles the source shortly) but are not yet in the local
        // destination. Pull the destination now so they reappear promptly instead of at the next
        // periodic sync — the same on-demand resync the routes already do for non-UIDPLUS moves.
        // Fire-and-forget; syncFolderOnDemand de-dups concurrent runs for the same folder.
        if (toFolder !== fromFolder) {
          this.syncFolderOnDemand(account, toFolder)
            .catch(err => console.warn(`bulkMoveMessages: post-stale destination resync failed (${err.message})`));
        }
      }
      return { uidMap: bySearch.uidMap, succeeded: bySearch.succeeded, failed: bySearch.failed };

    } catch (err) {
      console.warn(`bulkMoveMessages ${fromFolder} → ${toFolder}: batch failed (${err.message}), verifying via UID SEARCH`);
      // A thrown move may have applied partway; reconcile by search to report what actually moved.
      // Not counted as stale_mutation_uid — this is a move failure, not a stale-identity meeting.
      const bySearch = await this._reconcileMoveBySearch(account, uids, fromFolder, toFolder, destUidNextBefore, before);
      return { uidMap: bySearch.uidMap, succeeded: bySearch.succeeded, failed: bySearch.failed };
    }
  }

  // Reconcile a move whose UIDPLUS map is unavailable — the server returned an empty map (some
  // servers do this when the batch contains a stale UID, the #407 case), or the move threw partway.
  // Determines succeeded/failed by which requested UIDs still remain in the source (the pure
  // decision lives in classifyMoveBySearch). Destination UIDs are mapped only by content, from
  // `before`, the batch as a FETCH found it in the source before the move (pairMovedCopies): a
  // move into a folder that anything else is also filling cannot be mapped by order.
  // Returns { uidMap, succeeded, failed, staleCount } (staleCount is the inferred stale-UID count,
  // or null when it could not be determined).
  async _reconcileMoveBySearch(account, uids, fromFolder, toFolder, destUidNextBefore, before = null) {
    let remaining;
    try {
      remaining = await withFreshClient(account, async (client) => {
        const lock = await client.getMailboxLock(fromFolder);
        try { return await client.search({ uid: uids.join(',') }, { uid: true }); }
        finally { lock.release(); }
      });
    } catch (searchErr) {
      console.error(`bulkMoveMessages: source UID SEARCH failed (${searchErr.message}) — leaving all ${uids.length} for next sync`);
      return { uidMap: new Map(), succeeded: [], failed: uids, staleCount: null };
    }

    let destArrived = null;
    let arrivals = null;
    if (destUidNextBefore !== null) {
      try {
        arrivals = await withFreshClient(account, async (client) => {
          if (before) return fetchArrivals(client, toFolder, destUidNextBefore);
          const lock = await client.getMailboxLock(toFolder);
          try {
            const found = await client.search({ uid: `${destUidNextBefore}:*` }, { uid: true });
            // A non-array result (undefined: no mailbox selected, false: SEARCH failed) leaves the
            // destination unverified. Read as empty, it would report the whole batch stale.
            if (!Array.isArray(found)) throw new Error(`destination UID SEARCH returned ${found}`);
            // The filter guards the RFC 3501 `n:*` quirk, same as the staleness probe: when nothing
            // arrived, the server still returns the destination's newest existing message, and a
            // stale UID in the batch would be counted as having landed there.
            return new Map(found.filter(u => u >= destUidNextBefore).map(u => [u, null]));
          } finally { lock.release(); }
        });
        if (!arrivals) throw new Error('destination arrivals could not be read');
        destArrived = arrivals.size;
      } catch (destErr) {
        arrivals = null;
        console.warn(`bulkMoveMessages: destination verification failed (${destErr.message}) — trusting source-absence`);
      }
    }

    // Same non-array contract as the other search sites: search() resolves undefined when no
    // mailbox ended up selected and false when the SEARCH failed, neither of which throws, so
    // the catch above never sees it and classifyMoveBySearch would die on remainingUids.map.
    // Treat it exactly as a failed search: report everything failed and leave it for the next
    // sync. Assuming an empty source would be the dangerous reading, since "no UIDs remain"
    // means the entire batch moved successfully.
    if (!Array.isArray(remaining)) {
      console.error(`bulkMoveMessages: source UID SEARCH returned ${remaining} — leaving all ${uids.length} for next sync`);
      return { uidMap: new Map(), succeeded: [], failed: uids, staleCount: null };
    }
    const presentBefore = before ? new Set(before.keys()) : null;
    const c = classifyMoveBySearch(uids, remaining, destArrived, presentBefore);
    if (c.staleCount) {
      const reported = presentBefore ? c.staleCount : uids.length;
      console.warn(`bulkMoveMessages ${fromFolder} → ${toFolder}: ${c.staleCount} stale UID(s) in batch, reporting ${reported} failed for the next sync to reconcile`);
    }
    let uidMap = new Map();
    if (before && arrivals && c.succeeded.length) {
      uidMap = pairMovedCopies(c.succeeded.map(u => before.get(Number(u))), [...arrivals.values()]);
    }
    return { uidMap, succeeded: c.succeeded, failed: c.failed, staleCount: c.staleCount };
  }

  // Permanently delete a batch of UIDs already in the given folder (two-step:
  // flag \Deleted + expunge) in a single IMAP command sequence.
  // Returns { succeeded, failed, mismatched } — subsets of the input uids array.
  //
  // With UIDPLUS: UID EXPUNGE targets only the specified UIDs — safe.
  // Without UIDPLUS: plain EXPUNGE removes ALL \Deleted messages in the mailbox.
  // To prevent collateral damage, we temporarily unflag any other \Deleted messages
  // before expunging, then restore them in a finally block.
  //
  // `expectRows` (uid -> row) checks each server copy under the same lock, as
  // permanentDeleteMessage's expectRow does: a uid whose copy is another message is not deleted
  // and is returned in `mismatched`, and one nothing holds any more is returned in `succeeded`,
  // as a delete would have left it.
  async bulkPermanentDelete(account, uids, folder, { expectRows } = {}) {
    if (!uids.length) return { succeeded: [], failed: [], mismatched: [] };
    let toDelete = uids;
    let gone = [];
    let mismatched = [];
    try {
      await withFreshClient(account, async (client) => {
        const lock = await client.getMailboxLock(folder);
        try {
          if (expectRows) {
            const copies = new Map();
            // An unsolicited FETCH (a flag change) carries no envelope and must not stand in for the copy.
            for await (const msg of client.fetch(uids.map(String).join(','), { uid: true, envelope: true, internalDate: true }, { uid: true })) {
              if (msg.envelope) copies.set(msg.uid, msg);
            }
            const sorted = { gone: [], same: [], other: [] };
            const searched = new Map();
            for (const uid of uids) {
              const copy = copies.get(Number(uid));
              const row = expectRows.get(Number(uid));
              if (!copy) sorted.gone.push(uid);
              else if (!isRowsMessage(row, copy)) sorted.other.push(uid);
              else if (!bareMessageId(row.message_id) && await hasOtherMatch(client, row, uid, searched)) sorted.other.push(uid);
              else sorted.same.push(uid);
            }
            ({ gone, same: toDelete, other: mismatched } = sorted);
          }
          if (toDelete.length && !(await expungeUids(client, toDelete.map(String).join(',')))) {
            throw new Error('bulk messageDelete returned false — server did not confirm deletion');
          }
        } finally {
          lock.release();
        }
      });
      const refused = new Set(mismatched);
      return { succeeded: uids.filter(uid => !refused.has(uid)), failed: [], mismatched };
    } catch (err) {
      console.warn(`bulkPermanentDelete ${folder}: batch failed (${err.message}), verifying via UID SEARCH`);
      try {
        const remaining = await withFreshClient(account, async (client) => {
          const lock = await client.getMailboxLock(folder);
          try {
            return await client.search({ uid: toDelete.join(',') }, { uid: true });
          } finally {
            lock.release();
          }
        });
        // Same non-array contract as above. Throwing here lands in the catch below, which
        // already reports every uid as failed — the conservative answer when we cannot tell
        // what survived. This only replaces an opaque TypeError with a legible message.
        if (!Array.isArray(remaining)) {
          throw new Error(`verification SEARCH returned ${remaining}`, { cause: err });
        }
        const remainingSet = new Set(remaining.map(Number));
        const deleted = toDelete.filter(uid => !remainingSet.has(Number(uid)));
        const failed  = toDelete.filter(uid =>  remainingSet.has(Number(uid)));
        if (deleted.length) {
          console.log(`bulkPermanentDelete: ${deleted.length}/${toDelete.length} messages confirmed deleted via UID SEARCH`);
        }
        const done = new Set([...gone, ...deleted]);
        return { succeeded: uids.filter(uid => done.has(uid)), failed, mismatched };
      } catch (searchErr) {
        console.error(`bulkPermanentDelete: UID SEARCH verification failed: ${searchErr.message}`);
        return { succeeded: gone, failed: toDelete, mismatched };
      }
    }
  }

  async syncNow(userId, accountId = null) {
    const result = await query(
      'SELECT * FROM email_accounts WHERE user_id = $1 AND enabled = true AND protocol = $2',
      [userId, 'imap']
    );
    const accounts = accountId
      ? result.rows.filter(a => a.id === accountId)
      : result.rows;

    await Promise.all(accounts.map(async (account) => {
      // Guard against overlapping syncs — interval sync may already be running
      if (this.syncingAccounts.has(account.id)) {
        console.log(`syncNow: ${logAccount(account)} already syncing, skipping`);
        return;
      }
      const client = this.connections.get(account.id);
      if (!client) {
        console.log(`syncNow: ${logAccount(account)} not connected, reconnecting`);
        await this.connectAccount(account);
        return;
      }
      this.syncingAccounts.add(account.id);
      this.syncStartedAt.set(account.id, Date.now());
      let usedFreshSyncClient = false;
      try {
        // noBodyParts=true: metadata-only, same as the periodic interval sync.
        // Bodies are cached on first open; fetching them here would slow manual refresh.
        // For freshInboxSync providers (PurelyMail) the persistent connection can be "deaf"
        // to new mail, so a manual refresh must use a brand-new login too — otherwise the
        // button is less reliable than the automatic poll it's meant to shortcut.
        if (providerProfile(account).freshInboxSync) {
          usedFreshSyncClient = true;
          await this._syncInboxWithFreshLogin(account);
        } else {
          // The interval tick's wall-clock bound: imapflow has no per-command timeout and waits
          // up to 5 minutes on a half-open socket, holding the account's sync lock (no interval
          // sync either) for all of it. On the timeout the catch below closes the client.
          await raceTimeout(this.syncMessages(account, client, 'INBOX', 20, false, true), 55000, 'Manual sync');
        }
        console.log(`syncNow complete: ${logAccount(account)}`);
      } catch (err) {
        console.error(`syncNow error for ${logAccount(account)}:`, err.message);
        // Identity-guard: if this manual refresh hung and the staleness check meanwhile
        // reconnected a fresh client into the map slot, tear down ONLY the client this
        // syncNow used — never the healthy successor. Skip teardown entirely when the error
        // came from a fresh login (its own connection), not the persistent one.
        if (!usedFreshSyncClient) {
          const conn = this.connections.get(account.id);
          if (conn && conn === client) {
            // close(), not logout(): this runs because the sync already failed, so the
            // transport may be wedged, and syncingAccounts/syncStartedAt are only cleared
            // in the finally AFTER this. A hung logout pins the account's sync guard.
            try { conn.close(); } catch { /* already disconnected */ }
            this.connections.delete(account.id);
          }
        }
      } finally {
        this.syncingAccounts.delete(account.id);
        this.syncStartedAt.delete(account.id);
        this._syncAgainIfMailArrived(account);
      }
    }));

    this.broadcast({ type: 'sync_complete', accountId: accountId || null }, userId);
  }

  // Manual folder-structure resync (sidebar "Sync folders now" / accounts page).
  // Metadata-only LIST + upsert, so it skips the syncingAccounts lock — safe to
  // run alongside a message sync. Disconnected accounts reconnect instead, which
  // runs syncFolders as part of connectAccount's startup sequence.
  async syncFoldersNow(userId, accountId = null) {
    const result = await query(
      'SELECT * FROM email_accounts WHERE user_id = $1 AND enabled = true AND protocol = $2',
      [userId, 'imap']
    );
    const accounts = accountId
      ? result.rows.filter(a => a.id === accountId)
      : result.rows;

    await Promise.all(accounts.map(async (account) => {
      try {
        const client = this.connections.get(account.id);
        if (!client) {
          console.log(`syncFoldersNow: ${logAccount(account)} not connected, reconnecting`);
          await this.connectAccount(account);
        } else {
          // Timeboxed like the initial connect sync (see connectAccount) so a
          // hung LIST can't wedge the manual-resync request.
          await raceTimeout(this.syncFolders(account, client), 20000, 'Manual folder sync');
        }
        this.lastFolderSyncAt.set(account.id, Date.now());
        this.broadcast({ type: 'folders_synced', accountId: account.id }, account.user_id);
      } catch (err) {
        console.error(`syncFoldersNow error for ${logAccount(account)}:`, err.message);
      }
    }));
  }

  startSnoozeWatcher() {
    this._snoozeWakeupRunning = false;
    this._snoozeWatcherTimer = setInterval(() => {
      if (this._snoozeWakeupRunning) return;
      this._snoozeWakeupRunning = true;
      this._runSnoozeWakeup()
        .catch(err => console.error('Snooze wakeup error:', err.message))
        .finally(() => { this._snoozeWakeupRunning = false; });
    }, 60_000);
  }

  isWakingSnooze(snoozeId) {
    return this._wakingSnoozes.has(snoozeId);
  }

  // The snoozed messages that are live (still in the folder they were snoozed into), with what a
  // wake-up needs; `where` narrows them, aliasing the record sm (#269 wakes some by hand).
  async snoozedRows(where, params) {
    const result = await query(`
      SELECT sm.id AS snooze_id, sm.user_id, sm.account_id,
             sm.message_id_header, sm.original_folder, sm.snoozed_folder, m.uid, m.is_read
      FROM snoozed_messages sm
      JOIN messages m ON m.account_id = sm.account_id
                     AND m.message_id = sm.message_id_header
                     AND m.folder = sm.snoozed_folder
                     AND m.is_deleted = false
      WHERE ${where}
    `, params);
    return result.rows;
  }

  // Brings one snoozed message back to where it was snoozed from. On its own wake-up it comes back
  // unread, so the reader notices it; brought back by hand (#269) it keeps its read state.
  // `onlyIfDue` (the sweep) leaves a snooze that is no longer due. Returns whether it came back,
  // false when there was nothing left to wake; a wake of it already under way returns null.
  async wakeSnoozed(row, { markUnread = true, onlyIfDue = false } = {}) {
    const snoozeId = row.snooze_id;
    if (this._wakingSnoozes.has(snoozeId)) return null;
    this._wakingSnoozes.add(snoozeId);
    try {
      // `row` can be out of date: the sweep reads every due snooze first and wakes them one by
      // one, and the reader may unsnooze one by hand, or give it a later time, in between. Read
      // it again now that this wake holds it. Gone, no longer due, or its message no longer in
      // the Snoozed folder: nothing to do, where waking it again would move a UID that is not
      // there and count the message back into its folder twice. Otherwise go on with the
      // message's UID and read state as they are now.
      const [live] = await this.snoozedRows(
        `sm.id = $1${onlyIfDue ? ' AND sm.snooze_until <= NOW()' : ''}`, [snoozeId]);
      if (!live) return false;
      row = live;

      const accountResult = await query('SELECT * FROM email_accounts WHERE id = $1', [row.account_id]);
      if (!accountResult.rows.length) return false;
      const account = accountResult.rows[0];

      // The folder it was snoozed from can be gone since (deleted here or in another client, or a
      // Gmail label removed): the move would fail on every sweep, and Unsnooze with it, leaving
      // the message in Snoozed for good. It comes back to the Inbox instead.
      if (row.original_folder !== 'INBOX') {
        // A \Noselect folder (a deleted parent some servers keep for its children) cannot take it either.
        const { rows: [folder] } = await query('SELECT 1 FROM folders WHERE account_id = $1 AND path = $2 AND NOT no_select', [row.account_id, row.original_folder]);
        if (!folder) {
          console.log(`Snooze wakeup: ${row.original_folder} no longer exists, bringing ${row.message_id_header} back to INBOX`);
          row = { ...row, original_folder: 'INBOX' };
        }
      }

      // Guard source UID before the IMAP move so reconcileDeletes cannot delete
      // the DB row if an EXPUNGE arrives from the Snoozed folder while the move
      // is in flight.
      this._guardMoveUid(row.account_id, row.snoozed_folder, row.uid);
      let newUid;
      const removedRows = [];
      // Whether the destination's sync filed the message before this wake repointed its row.
      let filedBySync = false;
      try {
        // The move announces the message to the destination folder, whose sync can file it under
        // its new uid before the row below is repointed. Kept for that sync (see movedRowCarry):
        // it then takes this row's state (spam decision, category, annotations) and does not
        // treat the message as new mail: no rules, alerts or spam check for a snoozed message.
        const { rows: [snoozedRow] } = await query(
          'SELECT * FROM messages WHERE account_id = $1 AND folder = $2 AND uid = $3 AND message_id = $4',
          [row.account_id, row.snoozed_folder, row.uid, row.message_id_header]);
        if (snoozedRow) rememberDroppedRows(row.original_folder, [snoozedRow]);

        // Move back to original folder
        try {
          newUid = await this.moveMessageGetNewUid(
            account, row.uid, row.snoozed_folder, row.original_folder
          );
        } catch (err) {
          // Not moved: nothing for the sync to file, and a later copy must not pick this up.
          if (snoozedRow) takeCarry(row.account_id, row.original_folder, row.message_id_header, snoozedRow.date);
          throw err;
        }

        if (newUid != null) {
          try {
            // Repoint the row, unless the sync already filed the message under newUid: then that
            // row is the message (it took this one's state) and this one goes. Unread on its own
            // wake-up either way, in the database first, so the server's \Seen read by a sync in
            // between cannot leave it read.
            const unread = markUnread ? ', is_read = false, read_changed_at = NOW()' : '';
            let repointed = 0;
            try {
              ({ rowCount: repointed } = await query(
                `UPDATE messages SET folder = $1, uid = $4${unread} WHERE account_id = $2 AND message_id = $3 AND folder = $5 AND uid = $6
                   AND NOT EXISTS (SELECT 1 FROM messages d WHERE d.account_id = $2 AND d.folder = $1 AND d.uid = $4)`,
                [row.original_folder, row.account_id, row.message_id_header, newUid, row.snoozed_folder, row.uid]
              ));
            } catch (err) {
              if (err?.code !== '23505') throw err; // the sync's insert landed in between
            }
            // Whose row the message now is. Not inferred from a repoint that changed nothing: that
            // can also be the Snoozed row having gone (moved by another path) under this wake.
            const { rows: [destRow] } = await query(
              'SELECT id FROM messages WHERE account_id = $1 AND folder = $2 AND uid = $3',
              [row.account_id, row.original_folder, newUid]);
            if (!repointed && destRow) {
              filedBySync = true;
              const deletedRows = await query('DELETE FROM messages WHERE account_id = $1 AND message_id = $2 AND folder = $3 AND uid = $4 RETURNING thread_key',
                [row.account_id, row.message_id_header, row.snoozed_folder, row.uid]);
              removedRows.push(...deletedRows.rows);
              if (markUnread) {
                await query(`UPDATE messages SET is_read = false, read_changed_at = NOW() WHERE account_id = $1 AND folder = $2 AND uid = $3`,
                  [row.account_id, row.original_folder, newUid]);
              }
            }
            // Mark as unread on the server so the user notices it (not when the reader asked for it
            // back). The message is already back, so a refused flag is not a failed wake: it goes to
            // the flag push queue, which retries it and keeps the local state from being read back
            // over it meanwhile.
            if (markUnread) {
              try {
                await this.setFlag(account, newUid, row.original_folder, '\\Seen', false);
              } catch (err) {
                console.warn(`Snooze wakeup: could not mark message unread on server, queued for retry: ${err.message}`);
                if (destRow) this._enqueueFlagPush(row.account_id, destRow.id, '\\Seen', false);
              }
            }
          } finally {
            // The move named its uid. Unless the destination's sync filed the message, which takes
            // what was kept (it may not have yet: it inserts, then takes), nothing needs it any more,
            // and a later copy of the message must not pick it up.
            if (snoozedRow && !filedBySync) takeCarry(row.account_id, row.original_folder, row.message_id_header, snoozedRow.date);
          }
        } else {
          if (markUnread && row.message_id_header) {
            // The move named no new uid. Search the destination folder by Message-ID to locate and
            // unflag \Seen, but only when that finds one message: a Message-ID is not unique.
            try {
              await withFreshClient(account, async (client) => {
                const lock = await client.getMailboxLock(row.original_folder);
                try {
                  const uids = await client.search({ header: { 'Message-ID': row.message_id_header } }, { uid: true });
                  if (uids.length === 1) {
                    const r = await client.messageFlagsRemove(String(uids[0]), ['\\Seen'], { uid: true });
                    if (r === false) console.warn(`Snooze wakeup: messageFlagsRemove returned false for ${row.original_folder}`);
                  } else if (uids.length) {
                    console.warn(`Snooze wakeup: ${uids.length} messages in ${row.original_folder} carry Message-ID ${row.message_id_header}, leaving them as they are`);
                  } else {
                    console.warn(`Snooze wakeup: could not find message in ${row.original_folder} to mark unread (Message-ID: ${row.message_id_header})`);
                  }
                } finally {
                  lock.release();
                }
              });
            } catch (err) {
              console.warn(`Snooze wakeup: could not mark message unread on server (no UIDPLUS): ${err.message}`);
            }
          }
          // The new uid is not known, and the source uid can belong to another message in the
          // original folder (#665). Drop the row rather than keep it on that uid, and let a sync
          // of the folder file the message under its real one. Only this row: another message in
          // Snoozed may carry the same Message-ID, and a sync would not add its row back.
          // Its state was kept for that sync before the move.
          const deletedRows = await query(
            'DELETE FROM messages WHERE account_id = $1 AND message_id = $2 AND folder = $3 AND uid = $4 RETURNING thread_key',
            [row.account_id, row.message_id_header, row.snoozed_folder, row.uid]
          );
          removedRows.push(...deletedRows.rows);
          this.syncFolderOnDemand(account, row.original_folder)
            .catch(err => console.warn(`Snooze wakeup: sync of ${row.original_folder} failed: ${err.message}`));
        }
      } finally {
        if (removedRows.length) {
          await adjustFolderCounts(row.account_id, row.snoozed_folder, -1, row.is_read ? 0 : -1);
          notifyMessageRowsDeleted(account, removedRows, row.snoozed_folder);
        }
        this._unguardMoveUid(row.account_id, row.snoozed_folder, row.uid);
      }

      // Remove snooze record
      await query('DELETE FROM snoozed_messages WHERE id = $1', [row.snooze_id]);

      // Update folder counts: message leaves Snoozed and re-enters original_folder (unread on its own wake-up).
      // row.is_read reflects the read state in the Snoozed folder before the move.
      if (!removedRows.length) await adjustFolderCounts(row.account_id, row.snoozed_folder, -1, row.is_read ? 0 : -1);
      // A message the sync filed was counted by that sync.
      if (newUid != null && !filedBySync) adjustFolderCounts(row.account_id, row.original_folder, 1, markUnread || !row.is_read ? 1 : 0);

      // Notify the user's open clients so the message reappears
      this.broadcast({ type: 'snooze_wakeup', accountId: row.account_id }, row.user_id);

      console.log(`Snooze wakeup: message ${row.message_id_header} restored to ${row.original_folder}`);
      return true;
    } catch (err) {
      console.error(`Snooze wakeup failed for snooze_id ${row.snooze_id}:`, err.message);
      return false;
    } finally {
      this._wakingSnoozes.delete(snoozeId);
    }
  }

  async _runSnoozeWakeup() {
    // Find snoozed messages whose snooze_until has passed and which are still in
    // the snoozed folder (joined via stable Message-ID header).
    const due = { rows: await this.snoozedRows('sm.snooze_until <= NOW()', []) };

    for (const row of due.rows) {
      // One the reader is bringing back by hand right now is left to that.
      if (this._wakingSnoozes.has(row.snooze_id)) continue;
      await this.wakeSnoozed(row, { onlyIfDue: true });
    }

    // Clean up orphaned snooze records whose message has left the snoozed folder
    // (e.g. user manually moved it out) and are at least 5 minutes past due.
    await query(`
      DELETE FROM snoozed_messages sm
      WHERE sm.snooze_until <= NOW() - INTERVAL '5 minutes'
        AND NOT EXISTS (
          SELECT 1 FROM messages m
          WHERE m.account_id = sm.account_id
            AND m.message_id = sm.message_id_header
            AND m.folder = sm.snoozed_folder
            AND m.is_deleted = false
        )
    `);
  }

  broadcast(data, userId = null) {
    if (data?.accountId && ['new_messages', 'flags_synced', 'folder_updated', 'folder_emptied', 'snooze_wakeup', 'backfill_complete'].includes(data.type)) {
      this.scheduleCountRefresh(data.accountId, [data.folder]);
    }
    recordBroadcast(data?.type);
    const msg = JSON.stringify(data);
    this.wss.clients.forEach(ws => {
      if (ws.readyState === 1 && (!userId || ws.userId === userId)) {
        try { ws.send(msg); } catch (err) {
          console.error('WebSocket broadcast send error:', err.message);
        }
      }
    });
  }

  // A socket is authenticated once, at upgrade, so ending its session does not stop the
  // broadcasts above reaching it. The userId guard matters: a socket still authenticating
  // has no userId either, and would match a missing one. The close waits a turn: an upgrade
  // whose session lookup was answered in the same read from the store as the write that ended
  // the session authenticates a microtask after that write's callback, and would be missed.
  closeSockets(userId, { sessionId = null, exceptSessionId = null, reason = 'Unauthorized' } = {}) {
    if (!userId) return;
    setImmediate(() => {
      this.wss.clients.forEach(ws => {
        if (ws.userId !== userId) return;
        if (sessionId && ws.sessionId !== sessionId) return;
        // An admin resetting their own password keeps the session they did it from.
        if (exceptSessionId && ws.sessionId === exceptSessionId) return;
        ws.close(1008, reason);
      });
    });
  }

  // Guard a specific (accountId, folder, uid) triple so reconcileDeletes skips it.
  // Ref-counted so overlapping guards on the same triple (e.g. a bulk move holding it
  // for the whole batch while an inbox-rule move guards the same message) compose: an
  // unguard only frees the triple once the LAST holder releases it, so one operation
  // cannot strip another's in-flight protection.
  _guardMoveUid(accountId, folder, uid) {
    const key = `${accountId}:${folder}:${uid}`;
    this._pendingMoveUids.set(key, (this._pendingMoveUids.get(key) || 0) + 1);
  }

  _unguardMoveUid(accountId, folder, uid) {
    const key = `${accountId}:${folder}:${uid}`;
    const n = (this._pendingMoveUids.get(key) || 0) - 1;
    if (n > 0) this._pendingMoveUids.set(key, n);
    else this._pendingMoveUids.delete(key);
  }

  _isMoveUidGuarded(accountId, folder, uid) {
    return this._pendingMoveUids.has(`${accountId}:${folder}:${uid}`);
  }

  // Compare the server's UID set for every folder that has local messages against our DB
  // and hard-delete rows whose UIDs no longer exist on the server (deleted by another
  // client). Phase 1: collect all server UID sets via one pool connection (IMAP-only, no
  // DB writes). Phase 2: diff and delete outside the IMAP connection so a DB error never
  // evicts a healthy pool client.
  async reconcileDeletes(account) {
    // Reconcile rides the pool. While the secondary backoff is armed and no pooled session
    // exists, running could only trigger a grow the gate will refuse — skip the cycle
    // quietly instead of logging a "Reconcile connection error" per sync tick (#474 round
    // 5: ~5/hr of exactly that). The next tick retries; deletes reconcile late, not never.
    if (this._secondaryConnectBlocked(account.id) && !hasIdlePooledClient(connectionPools, account.id)) return;
    // Captured before the Phase 1 snapshot. Any row inserted or re-synced after this
    // instant (new IDLE mail, a bulk-move reinsert) is NOT in the snapshot yet, so it
    // would look like an orphan. Excluding rows synced at/after the cutoff closes that
    // TOCTOU window without an extra IMAP round-trip. synced_at defaults to now() on
    // every insert; null-synced legacy rows are treated as old and stay eligible.
    const reconcileStartedAt = new Date();
    // Only folders the server still advertises. A message row whose folder has been pruned
    // describes a mailbox that no longer exists, and trying to open it fails on every cycle.
    // syncFolders now removes those rows, so this is the second line of defence: it keeps a
    // single stranded row from reviving the loop if a folder disappears by another route.
    const folderResult = await query(
      `SELECT DISTINCT m.folder FROM messages m
        WHERE m.account_id = $1
          AND EXISTS (SELECT 1 FROM folders f WHERE f.account_id = m.account_id AND f.path = m.folder)`,
      [account.id]
    );
    if (!folderResult.rows.length) return;

    const folders = folderResult.rows.map(r => r.folder);

    // Phase 1 — fetch server UID sets for each folder (IMAP only, inside withFreshClient).
    const serverUidsByFolder = new Map(); // folder -> Set<number>
    try {
      await withFreshClient(account, async (client) => {
        for (const folder of folders) {
          let serverUids;
          try {
            const lock = await client.getMailboxLock(folder);
            try {
              serverUids = await client.search({ all: true }, { uid: true });
            } finally {
              lock.release();
            }
          } catch (err) {
            // The session itself is gone: every remaining folder would fail the same way. Throw,
            // so withFreshClient evicts it and the next cycle gets a live one (#832).
            if (isPooledClientDead(client)) throw err;
            // Folder may no longer exist on server or be temporarily inaccessible — skip it.
            console.warn(`Reconcile: could not open ${logAccount(account)}/${folder}: ${extractImapError(err)}`);
            continue;
          }
          // search() resolves rather than throws when it has nothing to report: undefined
          // if no mailbox ended up selected, false if the SEARCH itself failed. Neither is
          // iterable, so the catch above never sees it and new Set() threw here instead,
          // surfacing as a bogus "connection error" that aborted the whole reconcile.
          //
          // Skip the folder rather than storing an empty set. Phase 2 only walks folders
          // present in this map, so skipping leaves the folder untouched, whereas an empty
          // set would mark every local row an orphan and delete the folder's contents.
          if (!Array.isArray(serverUids)) {
            console.warn(`Reconcile: no UID list for ${logAccount(account)}/${folder} (search returned ${serverUids}) — skipping folder`);
            continue;
          }
          // An ARRAY is iterable, so the guard above never caught the case that matters: a
          // SEARCH that comes back empty, or short, for a folder the server just reported as
          // non-empty at SELECT. Trusted, that marks every cached row an orphan and empties
          // the folder locally. #472 (Strato/Dovecot): deleting one message in a 15-message
          // INBOX logged "removing 15 server-deleted message(s)"; backfill restored the rows
          // and the periodic reconcile purged them again, a ten-minute loop the user saw as
          // the mailbox flashing empty. Whether the SEARCH response was misparsed or the
          // server answered wrongly is not established, and does not need to be: two server
          // statements about the same folder disagree, so neither is trusted for deletion.
          // The integrity pass has made exactly this check since it was written.
          const exists = client.mailbox?.exists;
          if (Number.isFinite(exists) && serverUids.length !== exists) {
            console.warn(`Reconcile: UID list for ${logAccount(account)}/${folder} has ${serverUids.length} entries but the server reports ${exists} messages: not trusted, skipping folder`);
            continue;
          }
          serverUidsByFolder.set(folder, new Set(serverUids));
        }
      });
    } catch (err) {
      console.warn(`Reconcile connection error for ${logAccount(account)}: ${extractImapError(err)}`);
      return;
    }

    // Phase 2 — diff each folder's server UIDs against the DB and delete orphans.
    // Runs outside withFreshClient so DB errors never cause unnecessary pool eviction.
    let deletedCount = 0;
    for (const [folder, serverUidSet] of serverUidsByFolder) {
      const dbResult = await query(
        'SELECT uid FROM messages WHERE account_id = $1 AND folder = $2 AND (synced_at IS NULL OR synced_at < $3)',
        [account.id, folder, reconcileStartedAt]
      );
      const orphanUids = dbResult.rows
        .map(r => Number(r.uid))
        .filter(uid => !serverUidSet.has(uid) && !this._isMoveUidGuarded(account.id, folder, uid));

      if (orphanUids.length === 0) continue;

      console.log(`Reconcile: removing ${orphanUids.length} server-deleted message(s) from ${logAccount(account)}/${folder}`);
      // Re-assert the cutoff in the DELETE: a row updated to a fresh synced_at between
      // the SELECT above and here (e.g. a concurrent bulk-move reinsert) is spared.
      const deletedHere = await deleteReconciledMessageRows(account, folder, orphanUids, reconcileStartedAt);
      deletedCount += deletedHere;
    }

    if (deletedCount > 0) {
      this.broadcast({ type: 'sync_complete', accountId: account.id }, account.user_id);
      // Reconcile just removed server-deleted rows across one or more folders. If any was a GTD
      // thread's INBOX (or label) copy GTD section data is now stale — this covers threads archived or
      // deleted by an external mail client, which nothing else here would refresh. Cheap gate.
      await emitSectionsChanged(this.pluginFacade, account, deletedCount);
    }
  }

  async connectAllForUser(userId) {
    // Load the user's preferred sync interval before starting any account intervals.
    // Without this, a user who set e.g. 30 s would silently revert to 60 s after
    // a container restart until they next change the setting.
    try {
      const prefResult = await query('SELECT preferences FROM users WHERE id = $1', [userId]);
      const prefs = prefResult.rows[0]?.preferences || {};
      const sec = parseInt(prefs.syncInterval);
      // Bounded by MIN_SYNC_INTERVAL_MS rather than a bare 15 so the floor stays tied to the
      // constant AUTO_IDLE_DELAY_MS is checked against — raising one without the other is what
      // would silently disable IDLE again.
      if (sec * 1000 >= MIN_SYNC_INTERVAL_MS && sec <= 120) {
        this.userSyncIntervalMs.set(userId, sec * 1000);
      }
      const folderSec = parseInt(prefs.folderSyncInterval);
      if ([0, 900, 1800, 3600].includes(folderSec)) {
        this.userFolderSyncIntervalMs.set(userId, folderSec * 1000);
      }
    } catch (err) {
      console.warn(`Failed to load sync preference for user ${userId}:`, err.message);
    }

    const result = await query(
      'SELECT * FROM email_accounts WHERE user_id = $1 AND enabled = true AND protocol = $2',
      [userId, 'imap']
    );
    // Space out initial connects to stay under per-IP connection rate limits — wider for strict
    // providers (PurelyMail) and scaled by account count, so a large fleet doesn't storm the
    // server and trip an IP ban / account lock. (#218)
    // Skip accounts already connected OR mid-connect (e.g. via the health check).
    const eligible = result.rows.filter(a =>
      !this.connections.has(a.id) && !this.connectingAccounts.has(a.id));
    if (eligible.length) {
      const staggers = eligible.map(a => connectStaggerFor(providerProfile(a), eligible.length));
      const min = Math.min(...staggers), max = Math.max(...staggers);
      const totalMs = staggers.reduce((sum, v) => sum + v, 0);
      const range = min === max ? `${min}ms` : `${min}-${max}ms`;
      // Soak diagnostic (#218): shows the pacing at a glance so you don't have to infer it
      // from the gaps between the per-account "Connecting …" lines.
      console.log(`Auto-connecting ${eligible.length} account(s): connect stagger ${range}, ~${Math.round(totalMs / 1000)}s total spread`);
      let delay = 0;
      for (let i = 0; i < eligible.length; i++) {
        const account = eligible[i];
        setTimeout(
          () => this.connectAccount(account).catch(err =>
            console.error(`Auto-connect failed for ${logAccount(account)}:`, err.message)
          ),
          delay,
        );
        delay += staggers[i];
      }
    }
  }
}
