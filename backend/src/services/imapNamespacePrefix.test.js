// #846: on a server without NAMESPACE, imapflow takes the mailbox name in the answer to LIST "" ""
// as the personal namespace prefix. Northmail answers with its "Sent Items" mailbox, so every folder
// became "Sent Items/<folder>" and could not be opened. These run a REAL ImapFlow against a fake
// server, because the bug is in how imapflow reads that answer: an upgrade that changes it shows
// up here.

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import net from 'node:net';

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

import { ImapFlow } from 'imapflow';
import { dropBogusListPrefix, withFreshClient, evictPool } from './imapManager.js';
import { query } from './db.js';
import { resolveForConnection } from './hostValidation.js';
import { getConnectionPolicy } from './connectionPolicy.js';

// The two layouts. Northmail: flat folders, and LIST "" "" answered with a real mailbox. Courier
// style: everything under INBOX., and LIST "" "" answered with that root, which is a real prefix.
const LAYOUTS = {
  northmail: {
    root: '* LIST (\\HasNoChildren \\Sent) "/" "Sent Items"',
    all: ['(\\HasNoChildren \\Archive) "/" "Archive"', '(\\HasNoChildren \\Trash) "/" "Deleted Items"',
      '(\\HasNoChildren \\Drafts) "/" "Drafts"', '(\\HasNoChildren) "/" "INBOX"',
      '(\\HasNoChildren \\Junk) "/" "Junk Email"', '(\\HasNoChildren \\Sent) "/" "Sent Items"'],
  },
  courier: {
    root: '* LIST (\\Noselect) "." "INBOX"',
    all: ['(\\HasChildren) "." "INBOX"', '(\\HasNoChildren) "." "INBOX.Sent"', '(\\HasNoChildren) "." "INBOX.Trash"'],
  },
};

function startFakeImap() {
  const state = { layout: 'northmail', selects: [] };
  const server = net.createServer((socket) => {
    socket.on('error', () => {});
    socket.write('* OK [CAPABILITY IMAP4rev1] fake ready\r\n');
    let buffered = '';
    socket.on('data', (chunk) => {
      buffered += chunk.toString('latin1');
      for (;;) {
        const end = buffered.indexOf('\r\n');
        if (end < 0) return;
        const line = buffered.slice(0, end);
        buffered = buffered.slice(end + 2);
        const [tag, command = ''] = line.split(' ');
        const verb = command.toUpperCase();
        const layout = LAYOUTS[state.layout];
        if (verb === 'LIST') {
          const rootOnly = /LIST "[^"]*" ""$/.test(line);
          const rows = rootOnly ? [layout.root] : layout.all.map(row => `* LIST ${row}`);
          socket.write(`${rows.join('\r\n')}\r\n${tag} OK done\r\n`);
        } else if (verb === 'SELECT' || verb === 'EXAMINE') {
          state.selects.push(line.slice(line.indexOf(' ', tag.length + 1) + 1));
          socket.write(`* 0 EXISTS\r\n* OK [UIDVALIDITY 1] ok\r\n* OK [UIDNEXT 1] ok\r\n* FLAGS (\\Seen)\r\n${tag} OK [READ-WRITE] done\r\n`);
        } else if (verb === 'LOGOUT') {
          socket.end(`* BYE\r\n${tag} OK done\r\n`);
        } else {
          socket.write(`${tag} OK done\r\n`);
        }
      }
    });
  });
  return { server, state };
}

let fake;
let port;
const connect = async () => {
  const client = new ImapFlow({ host: '127.0.0.1', port, secure: false, auth: { user: 'u', pass: 'p' }, logger: false });
  await client.connect();
  return client;
};

beforeAll(async () => {
  fake = startFakeImap();
  await new Promise((resolve) => fake.server.listen(0, '127.0.0.1', resolve));
  port = fake.server.address().port;
});
afterAll(() => new Promise((resolve) => fake.server.close(resolve)));
beforeEach(() => { fake.state.selects = []; });

describe('a namespace prefix imapflow read from LIST "" "" (#846)', () => {
  it('Northmail: imapflow takes "Sent Items/" as the prefix; it is dropped, so folders keep their real paths', async () => {
    fake.state.layout = 'northmail';
    const client = await connect();
    try {
      expect(client.namespace.prefix).toBe('Sent Items/'); // the imapflow behavior this works around
      expect(await dropBogusListPrefix(client, 'acct-north', new Map())).toBe(true);
      const paths = (await client.list()).map(mb => mb.path).sort();
      expect(paths).toEqual(['Archive', 'Deleted Items', 'Drafts', 'INBOX', 'Junk Email', 'Sent Items']);
      await client.mailboxOpen('Junk Email');
      expect(fake.state.selects.at(-1)).toMatch(/^"?Junk Email"?$/);
    } finally {
      await client.logout();
    }
  });

  it('Courier style: a prefix the server keeps its mailboxes under stays', async () => {
    fake.state.layout = 'courier';
    const client = await connect();
    try {
      expect(client.namespace.prefix).toBe('INBOX.');
      expect(await dropBogusListPrefix(client, 'acct-courier', new Map())).toBe(false);
      expect(client.namespace.prefix).toBe('INBOX.');
      const paths = (await client.list()).map(mb => mb.path).sort();
      expect(paths).toEqual(['INBOX', 'INBOX.Sent', 'INBOX.Trash']);
    } finally {
      await client.logout();
    }
  });

  it('decides once per account: a later connection drops it without listing again', async () => {
    fake.state.layout = 'northmail';
    const verdicts = new Map();
    const first = await connect();
    await dropBogusListPrefix(first, 'acct-once', verdicts);
    await first.logout();
    const second = await connect();
    try {
      const list = vi.spyOn(second, 'list');
      expect(await dropBogusListPrefix(second, 'acct-once', verdicts)).toBe(true);
      expect(list).not.toHaveBeenCalled();
      expect(second.namespace.prefix).toBe('');
    } finally {
      await second.logout();
    }
  });

  it('leaves a server with NAMESPACE, or with no prefix, alone', async () => {
    expect(await dropBogusListPrefix({ namespace: { prefix: 'INBOX.' }, capabilities: new Map([['NAMESPACE', true]]) }, 'a', new Map())).toBe(false);
    expect(await dropBogusListPrefix({ namespace: { prefix: '' }, capabilities: new Map() }, 'a', new Map())).toBe(false);
  });
});

describe('every MailFlow connection gets the correction', () => {
  const ACCOUNT = { id: 'acct-846', imap_host: '127.0.0.1', imap_tls: false, imap_skip_tls_verify: false, auth_user: 'u', auth_pass: 'enc' };
  beforeEach(() => {
    ACCOUNT.imap_port = port;
    getConnectionPolicy.mockResolvedValue({ allowPrivateHosts: true, allowInsecureTls: true });
    resolveForConnection.mockResolvedValue({ host: '127.0.0.1', addresses: ['127.0.0.1'], servername: null });
    query.mockResolvedValue({ rows: [] });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => { evictPool(ACCOUNT.id); console.warn.mockRestore(); });

  it('a pooled session on the Northmail layout opens "Junk Email", not "Sent Items/Junk Email"', async () => {
    fake.state.layout = 'northmail';
    await withFreshClient(ACCOUNT, async (client) => {
      expect(client.namespace.prefix).toBe('');
      const lock = await client.getMailboxLock('Junk Email');
      lock.release();
    });
    expect(fake.state.selects.at(-1)).toMatch(/^"?Junk Email"?$/);
  });
});
