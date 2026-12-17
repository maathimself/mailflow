// #912: adding an account sent a new-mail notification for every unread message among the newest
// ones its first sync fetched, although they had been in the mailbox for days. The first time a sync
// looks at a folder it records the folder's UIDNEXT, and only mail at or above it alerts.
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('imapflow', () => ({ ImapFlow: vi.fn() }));
vi.mock('./db.js', () => ({ query: vi.fn() }));
vi.mock('./messageParser.js', async (importOriginal) => ({ ...(await importOriginal()), parseMessage: vi.fn(), enrichParsedMetadata: vi.fn((p) => p) }));
vi.mock('../routes/oauth.js', () => ({ refreshMicrosoftToken: vi.fn(), refreshGoogleToken: vi.fn() }));
vi.mock('./emailSanitizer.js', () => ({ sanitizeEmail: vi.fn() }));
vi.mock('./encryption.js', () => ({ decrypt: vi.fn(() => 'pw') }));
vi.mock('./aiProvider.js', () => ({ getAiStatus: vi.fn(), completeText: vi.fn() }));
vi.mock('./pushNotifications.js', () => ({ sendPushToUser: vi.fn() }));
vi.mock('./notifyNewMail.js', () => ({ notifyNewMail: vi.fn() }));
vi.mock('./hostValidation.js', () => ({ resolveForConnection: vi.fn(), createPinnedLookup: vi.fn() }));
vi.mock('./connectionPolicy.js', () => ({ getConnectionPolicy: vi.fn() }));
vi.mock('./spamPipeline.js', () => ({ classifyAndTagMessage: vi.fn() }));
vi.mock('./mailAccess.js', () => ({ getAccountAddresses: vi.fn(async () => []) }));
vi.mock('./inboxRules.js', async (importOriginal) => ({
  ...(await importOriginal()),
  applyBlockList: vi.fn(async (messages) => messages),
  applyInboxRules: vi.fn(async (messages) => ({ remaining: messages, mutedIds: new Set(), notifyMessages: [] })),
}));

import { ImapManager } from './imapManager.js';
import { query } from './db.js';
import { parseMessage } from './messageParser.js';
import { notifyNewMail } from './notifyNewMail.js';
import { applyInboxRules } from './inboxRules.js';

const account = {
  id: 'acct-912', user_id: 'user-1', name: 'Work', email_address: 'me@example.com',
  imap_host: 'imap.example.com', gtd_enabled: false, categorization_enabled: false,
};

// The folders row as the database holds it, and the cached messages' UIDs.
let folderRow;
let cachedUids;
let racingFirstLook;

function mockDb() {
  query.mockImplementation(async (sql, params = []) => {
    if (sql.includes('SELECT uid_validity, highest_modseq, notify_from_uid, notify_uid_validity FROM folders')) {
      return { rows: folderRow ? [{ ...folderRow }] : [] };
    }
    if (sql.includes('INSERT INTO folders (account_id, path, name, notify_from_uid, notify_uid_validity)')) {
      // Another sync's first look, stored between this sync's SELECT and its INSERT.
      if (racingFirstLook) { folderRow = { ...folderRow, ...racingFirstLook }; racingFirstLook = null; }
      const [, , uidNext, validity] = params;
      if (folderRow && folderRow.notify_from_uid != null && String(folderRow.notify_uid_validity) === String(validity)) return { rows: [] };
      folderRow = { uid_validity: null, highest_modseq: null, ...folderRow, notify_from_uid: uidNext, notify_uid_validity: validity };
      return { rows: [{ notify_from_uid: uidNext }] };
    }
    if (sql.includes('SELECT notify_from_uid FROM folders WHERE account_id = $1 AND path = $2 AND notify_uid_validity = $3')) {
      return { rows: folderRow && String(folderRow.notify_uid_validity) === String(params[2]) ? [{ notify_from_uid: folderRow.notify_from_uid }] : [] };
    }
    if (sql.includes('INSERT INTO folders')) {
      folderRow = { highest_modseq: null, notify_from_uid: null, notify_uid_validity: null, ...folderRow, uid_validity: params[4] ?? folderRow?.uid_validity };
      return { rows: [] };
    }
    if (sql.includes('COUNT(*) FILTER (WHERE is_read = false)')) return { rows: [{ n: 0 }] };
    if (sql.includes('COALESCE(MAX(uid), 0)')) return { rows: [{ max_uid: cachedUids.length ? Math.max(...cachedUids) : 0 }] };
    if (sql.includes('SELECT uid FROM messages WHERE account_id = $1 AND folder = $2 AND uid = ANY')) {
      return { rows: params[2].filter(u => cachedUids.includes(Number(u))).map(uid => ({ uid })) };
    }
    if (sql.includes('INSERT INTO messages')) {
      const uid = Number(params[1]);
      cachedUids.push(uid);
      return { rows: [{ id: `row-${uid}`, is_new: true }] };
    }
    return { rows: [] };
  });
}

function unread(uid) {
  return {
    uid, messageId: `<m${uid}@example.com>`, subject: `Message ${uid}`, fromName: 'Them', fromEmail: 'them@example.com',
    to: [], cc: [], replyTo: [], inReplyTo: null, references: null, date: new Date('2026-12-10T10:00:00Z'),
    snippet: 'hi', isRead: false, isStarred: false, hasAttachments: false, flags: [], isBulk: false, parsedHeaders: {},
  };
}

// A selected mailbox holding `uids`, whose UIDNEXT at SELECT was `uidNext`. Mail can be added to
// `uids` after the SELECT, as delivery during the sync would.
function makeClient({ uids, uidNext, uidValidity = 100 }) {
  return {
    noop: vi.fn(async () => true),
    getMailboxLock: vi.fn(async () => ({ release: vi.fn() })),
    mailbox: { exists: uids.length, uidValidity, uidNext, highestModseq: null },
    fetch: vi.fn(async function* (range, query, options) {
      if (options?.uid) {
        const from = Number(String(range).split(':')[0]);
        for (const uid of uids) if (uid >= from) yield { uid, flags: new Set() };
      } else {
        for (const uid of uids) yield { uid, flags: new Set() };
      }
    }),
  };
}

function makeMgr() {
  const mgr = Object.create(ImapManager.prototype);
  mgr.broadcast = vi.fn();
  mgr.maybeClassifyNewMessage = vi.fn();
  mgr._notificationsEnabled = vi.fn(async () => true);
  mgr._bgConnSem = { acquire: vi.fn(async () => {}), release: vi.fn() };
  mgr.backfillMessages = vi.fn(async () => {});
  mgr.pluginFacade = {};
  return mgr;
}

const alertedUids = () => notifyNewMail.mock.calls.flatMap(([{ alertMessages }]) => alertMessages.map(m => m.uid));
const broadcastAlerts = (mgr) => mgr.broadcast.mock.calls
  .filter(([m]) => m?.type === 'new_messages')
  .map(([m]) => ({ count: m.count, alertCount: m.alertCount, alerted: m.alertMessages.map(a => a.uid) }));

beforeEach(() => {
  vi.clearAllMocks();
  // Body prefetch and auto-contacts run after the alerts and are not under test here.
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  folderRow = undefined;
  racingFirstLook = null;
  cachedUids = [];
  mockDb();
  parseMessage.mockImplementation(async (msg) => unread(msg.uid));
});

describe('new-mail alerts on the first sync of a folder (#912)', () => {
  it('stores the unread mail already there without alerting, and records the boundary', async () => {
    const mgr = makeMgr();
    const client = makeClient({ uids: [501, 502, 503], uidNext: 504 });

    const result = await mgr.syncMessages(account, client, 'INBOX', 50, false, true);

    expect(result.insertedCount).toBe(3);
    expect(notifyNewMail).not.toHaveBeenCalled();
    // The list still learns of the rows; only the alert is held back.
    expect(broadcastAlerts(mgr)).toEqual([{ count: 3, alertCount: 0, alerted: [] }]);
    expect(folderRow.notify_from_uid).toBe(504);
  });

  it('alerts for mail that lands while the first sync runs', async () => {
    const mgr = makeMgr();
    const uids = [501, 502];
    const client = makeClient({ uids, uidNext: 503 });
    uids.push(503, 504); // delivered after the SELECT

    await mgr.syncMessages(account, client, 'INBOX', 50, false, true);

    expect(alertedUids()).toEqual([503, 504]);
  });

  it('alerts for new mail on the syncs after that', async () => {
    const mgr = makeMgr();
    const uids = [501, 502];
    await mgr.syncMessages(account, makeClient({ uids, uidNext: 503 }), 'INBOX', 50, false, true);
    uids.push(503);

    await mgr.syncMessages(account, makeClient({ uids, uidNext: 504 }), 'INBOX', 50, false, true);

    expect(alertedUids()).toEqual([503]);
    expect(folderRow.notify_from_uid).toBe(503);
  });

  it('keeps holding back old mail on a later sync that still finds some of it uncached', async () => {
    const mgr = makeMgr();
    folderRow = { uid_validity: 100, highest_modseq: null, notify_from_uid: 510, notify_uid_validity: 100 };
    cachedUids = [505];
    const client = makeClient({ uids: [505, 507, 511], uidNext: 512 });

    await mgr.syncMessages(account, client, 'INBOX', 50, false, true);

    expect(alertedUids()).toEqual([511]);
  });

  it('alerts for mail delivered to a folder that was empty when MailFlow first looked', async () => {
    const mgr = makeMgr();
    const uids = [];
    await mgr.syncMessages(account, makeClient({ uids, uidNext: 40 }), 'INBOX', 50, false, true);
    expect(folderRow.notify_from_uid).toBe(40);
    uids.push(40, 41);

    await mgr.syncMessages(account, makeClient({ uids, uidNext: 42 }), 'INBOX', 50, false, true);

    expect(alertedUids()).toEqual([40, 41]);
  });

  it('alerts for everything in a folder from before the upgrade (boundary 0)', async () => {
    const mgr = makeMgr();
    folderRow = { uid_validity: 100, highest_modseq: null, notify_from_uid: 0, notify_uid_validity: 100 };
    const client = makeClient({ uids: [501, 502], uidNext: 503 });

    await mgr.syncMessages(account, client, 'INBOX', 50, false, true);

    expect(alertedUids()).toEqual([501, 502]);
    expect(folderRow.notify_from_uid).toBe(0);
  });

  it('alerts as before on a server that reports no UIDNEXT', async () => {
    const mgr = makeMgr();
    const client = makeClient({ uids: [501, 502], uidNext: undefined });

    await mgr.syncMessages(account, client, 'INBOX', 50, false, true);

    expect(alertedUids()).toEqual([501, 502]);
  });

  it('moves the boundary to the new UIDNEXT after a UIDVALIDITY change', async () => {
    const mgr = makeMgr();
    folderRow = { uid_validity: 99, highest_modseq: null, notify_from_uid: 0, notify_uid_validity: 99 };
    const uids = [1, 2, 3];
    const client = makeClient({ uids, uidNext: 4, uidValidity: 100 });
    uids.push(4);

    await mgr.syncMessages(account, client, 'INBOX', 50, false, true);

    expect(folderRow.notify_from_uid).toBe(4);
    expect(alertedUids()).toEqual([4]);
  });

  it('takes a new boundary when backfill noticed the UIDVALIDITY change first', async () => {
    const mgr = makeMgr();
    // Backfill purged the folder and stamped the new UIDVALIDITY; the boundary is still the old epoch's.
    folderRow = { uid_validity: 100, highest_modseq: null, notify_from_uid: 5000, notify_uid_validity: 99 };
    const uids = [1, 2, 3];
    const client = makeClient({ uids, uidNext: 4, uidValidity: 100 });
    uids.push(4);

    await mgr.syncMessages(account, client, 'INBOX', 50, false, true);

    expect(folderRow).toEqual(expect.objectContaining({ notify_from_uid: 4, notify_uid_validity: 100 }));
    expect(alertedUids()).toEqual([4]);
  });

  it('alerts for everything after a UIDVALIDITY change on a server that reports no UIDNEXT', async () => {
    const mgr = makeMgr();
    folderRow = { uid_validity: 99, highest_modseq: null, notify_from_uid: 5000, notify_uid_validity: 99 };
    const client = makeClient({ uids: [1, 2], uidNext: undefined, uidValidity: 100 });

    await mgr.syncMessages(account, client, 'INBOX', 50, false, true);

    expect(alertedUids()).toEqual([1, 2]);
  });

  it('keeps the boundary another sync stored first, rather than a later one', async () => {
    const mgr = makeMgr();
    const client = makeClient({ uids: [501, 502, 503, 504], uidNext: 505 });
    racingFirstLook = { notify_from_uid: 503, notify_uid_validity: 100 };

    await mgr.syncMessages(account, client, 'INBOX', 50, false, true);

    expect(folderRow.notify_from_uid).toBe(503);
    expect(alertedUids()).toEqual([503, 504]);
  });

  it('decides by the UID the message arrived with, before a rule moves it', async () => {
    const mgr = makeMgr();
    const uids = [501];
    const client = makeClient({ uids, uidNext: 502 });
    uids.push(502);
    // A "Notify me" rule files both elsewhere, where each gets the other side's kind of UID.
    applyInboxRules.mockImplementationOnce(async (messages) => ({
      remaining: [],
      mutedIds: new Set(),
      notifyMessages: messages.map(m => ({ ...m, folder: 'Work', uid: m.uid === 501 ? 9000 : 3 })),
    }));

    await mgr.syncMessages(account, client, 'INBOX', 50, false, true);

    expect(notifyNewMail).toHaveBeenCalledTimes(1);
    expect(notifyNewMail.mock.calls[0][0].alertMessages.map(m => m.id)).toEqual(['row-502']);
    expect(notifyNewMail.mock.calls[0][0].alertCount).toBe(1);
  });
});
