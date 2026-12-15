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

import { ImapManager, evictPool } from './imapManager.js';
import { ImapFlow } from 'imapflow';
import { query } from './db.js';
import { resolveForConnection } from './hostValidation.js';
import { getConnectionPolicy } from './connectionPolicy.js';

// #787: the folder-status pass opened a fresh IMAP login per account every minute on every
// provider without secondaryOverPool, while the account already held live sessions. These
// drive the real scheduler for three minutes and count logins: ImapFlow is mocked, so one
// construction is one login.
const STATUS = { messages: 3, unseen: 1, uidNext: 10, uidValidity: 7, highestModseq: null };

let account;

function arrange(host) {
  account = { id: `acct-787-${host}`, user_id: 'u1', protocol: 'imap', enabled: true, imap_host: host, imap_port: 993, imap_tls: true, email_address: 'me@example.test', auth_user: 'me', auth_pass: 'enc' };
  ImapFlow.mockImplementation(function () {
    const client = new EventEmitter();
    client.usable = true;
    client.connect = vi.fn(() => Promise.resolve());
    client.logout = vi.fn(() => Promise.resolve());
    client.close = vi.fn();
    client.status = vi.fn(() => Promise.resolve({ ...STATUS }));
    return client;
  });
  query.mockImplementation(async (sql) => {
    if (sql.startsWith('SELECT * FROM email_accounts')) return { rows: [account] };
    if (sql.includes("nextval('folder_status_revision')")) return { rows: [{ revision: String(Date.now()), started_at: new Date() }] };
    if (sql.startsWith('SELECT f.*')) {
      return { rows: [{ path: 'INBOX', status_synced_at: new Date(), status_synced_uid_validity: '7',
        status_synced_uid_next: 10, status_synced_modseq: null, cached_total: '3', cached_unread: '1' }] };
    }
    if (sql.includes('UPDATE folders SET server_total_count')) return { rows: [{ id: 1 }] };
    return { rows: [] };
  });
  new ImapManager({ clients: new Set() });
}

async function runFolderStatusFor(ms) {
  await vi.advanceTimersByTimeAsync(ms);
  return ImapFlow.mock.results.map(r => r.value);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  getConnectionPolicy.mockResolvedValue({ allowPrivateHosts: true, allowInsecureTls: true });
  resolveForConnection.mockResolvedValue({ host: '127.0.0.1', addresses: ['127.0.0.1'], servername: null });
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  if (account) evictPool(account.id);
});

describe('folder status reuses a pooled session instead of a login per cycle (#787)', () => {
  it.each([
    ['imap.example.com'],
    ['imap.strato.de'],
    ['outlook.office365.com'],
    ['imap.mail.me.com'],
    ['imap.qq.com'],
  ])('%s: one login across three cycles', async (host) => {
    arrange(host);
    const clients = await runFolderStatusFor(3 * 60000 + 15000);
    const statusCalls = clients.reduce((n, c) => n + c.status.mock.calls.length, 0);
    expect(statusCalls).toBeGreaterThanOrEqual(3);
    expect(ImapFlow).toHaveBeenCalledTimes(1);
    expect(clients[0].close).not.toHaveBeenCalled();
  });

  it('PurelyMail keeps its fresh login per cycle, closed after each', async () => {
    arrange('imap.purelymail.com');
    const clients = await runFolderStatusFor(3 * 60000 + 15000);
    expect(clients.length).toBeGreaterThanOrEqual(3);
    for (const c of clients) expect(c.close).toHaveBeenCalled();
  });
});
