// #927: 163.com's Coremail leaves UIDNEXT out of every STATUS reply and does not offer CONDSTORE
// (it answers BAD to a STATUS that asks for HIGHESTMODSEQ). These run a REAL ImapFlow against a
// fake server that answers as the reporter's transcript shows, so a change in how imapflow builds
// or reads STATUS shows up here.

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import net from 'node:net';

vi.mock('./db.js', () => ({ query: vi.fn() }));

import { ImapFlow } from 'imapflow';
import { query } from './db.js';
import { observeFolder, folderNeedsSync } from './folderStatus.js';

function startCoremail() {
  const state = { statusLines: [] };
  const server = net.createServer((socket) => {
    socket.on('error', () => {});
    socket.write('* OK Coremail System IMap Server Ready\r\n');
    let buffered = '';
    socket.on('data', (chunk) => {
      buffered += chunk.toString('utf8');
      for (;;) {
        const end = buffered.indexOf('\r\n');
        if (end < 0) return;
        const line = buffered.slice(0, end);
        buffered = buffered.slice(end + 2);
        const [tag, command = ''] = line.split(' ');
        const verb = command.toUpperCase();
        if (verb === 'CAPABILITY') {
          socket.write(`* CAPABILITY IMAP4rev1 XLIST SPECIAL-USE ID LITERAL+ UIDPLUS SASL-IR\r\n${tag} OK CAPABILITY completed\r\n`);
        } else if (verb === 'STATUS') {
          state.statusLines.push(line);
          if (/HIGHESTMODSEQ/i.test(line)) socket.write(`${tag} BAD Parse command error\r\n`);
          else socket.write(`* STATUS "INBOX" (MESSAGES 61 UIDVALIDITY 1 UNSEEN 2)\r\n${tag} OK STATUS completed\r\n`);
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
beforeAll(async () => {
  fake = startCoremail();
  await new Promise(resolve => fake.server.listen(0, '127.0.0.1', resolve));
  port = fake.server.address().port;
});
afterAll(() => new Promise(resolve => fake.server.close(resolve)));
beforeEach(() => { query.mockReset(); fake.state.statusLines = []; });

async function connect() {
  const client = new ImapFlow({ host: '127.0.0.1', port, secure: false, auth: { user: 'u@163.com', pass: 'p' }, logger: false, disableAutoIdle: true });
  await client.connect();
  return client;
}

describe('a server without UIDNEXT in STATUS (163.com Coremail, #927)', () => {
  it('is observed, with counts saved and UIDNEXT stored as unknown', async () => {
    query.mockResolvedValueOnce({ rows: [{ revision: '5', started_at: new Date(0) }] })
      .mockResolvedValueOnce({ rows: [{ id: 'f' }] });
    const client = await connect();
    try {
      const status = await observeFolder(client, 'acc', 'INBOX');
      expect(status).toMatchObject({ messages: 61, unseen: 2 });
      expect(status.uidNext).toBeUndefined();
      // Saved as server counts, no error recorded.
      expect(query.mock.calls[1][0]).toContain('status_error=NULL');
      expect(query.mock.calls[1][1].slice(0, 6)).toEqual(['acc', 'INBOX', 61, 2, null, '1']);
    } finally {
      await client.logout();
    }
    // HIGHESTMODSEQ is never asked of a server without CONDSTORE, so no BAD answer.
    expect(fake.state.statusLines).toHaveLength(1);
    expect(fake.state.statusLines[0]).not.toMatch(/HIGHESTMODSEQ/i);
  });

  it('is not resynced every cycle once its folder has been checked', async () => {
    query.mockResolvedValueOnce({ rows: [{ revision: '6', started_at: new Date(0) }] })
      .mockResolvedValueOnce({ rows: [{ id: 'f' }] });
    const client = await connect();
    let status;
    try { status = await observeFolder(client, 'acc', 'INBOX'); } finally { await client.logout(); }
    const checked = { status_synced_at: new Date(0), status_synced_uid_validity: '1', status_synced_uid_next: null, status_synced_modseq: null, cached_total: '61', cached_unread: '2' };
    expect(folderNeedsSync(checked, status, 60000)).toBe(false);
    expect(folderNeedsSync({ ...checked, cached_total: '60' }, status, 60000)).toBe(true);
  });
});
