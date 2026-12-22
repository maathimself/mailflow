// A first sync fetches by sequence number and asks again, from header blocks, for what the FETCH
// left out (QQ's unparseable ENVELOPE lines, #914). A message expunged during the FETCH goes
// missing too, and its sequence number can then be past the end of the folder, which Dovecot-style
// servers refuse with BAD. That second ask must neither name such numbers nor fail the sync.
import { describe, it, expect, vi } from 'vitest';

vi.mock('./db.js', () => ({ query: vi.fn(async () => ({ rows: [] })) }));
vi.mock('../routes/oauth.js', () => ({ refreshMicrosoftToken: vi.fn(), refreshGoogleToken: vi.fn() }));
vi.mock('./emailSanitizer.js', () => ({ sanitizeEmail: vi.fn() }));
vi.mock('./encryption.js', () => ({ decrypt: vi.fn(() => 'pw') }));
vi.mock('./aiProvider.js', () => ({ getAiStatus: vi.fn(), completeText: vi.fn() }));
vi.mock('./pushNotifications.js', () => ({ sendPushToUser: vi.fn(async () => {}) }));
vi.mock('./hostValidation.js', () => ({ resolveForConnection: vi.fn(), createPinnedLookup: vi.fn() }));
vi.mock('./connectionPolicy.js', () => ({ getConnectionPolicy: vi.fn() }));
vi.mock('./spamPipeline.js', () => ({ classifyAndTagMessage: vi.fn(async () => ({ verdict: 'ham' })) }));
vi.mock('./mailAccess.js', () => ({ getAccountAddresses: vi.fn(async () => []) }));
vi.mock('./webhooks.js', () => ({ notifyWebhook: vi.fn(async () => {}) }));
vi.mock('./inboxRules.js', async importOriginal => ({
  ...(await importOriginal()),
  applyInboxRules: vi.fn(async messages => ({ remaining: messages, mutedIds: new Set(), notifyMessages: [] })),
}));

import { fetchBySequence } from './imapManager.js';

// A connection whose first FETCH answers `returned` (sequence numbers), whose folder then holds
// `existsAfter` messages, and whose header-only FETCH runs `refetch(ids)`.
function fakeClient({ returned, existsAfter, refetch }) {
  const calls = [];
  const client = {
    mailbox: { exists: existsAfter + (returned.length ? 1 : 0) },
    fetch(range, query, opts) {
      calls.push({ range, headersOnly: !!query.headers, opts });
      if (!query.headers) {
        return (async function* () {
          for (const seq of returned) yield { seq, uid: 100 + seq, envelope: { subject: `m${seq}` } };
          client.mailbox.exists = existsAfter;
        })();
      }
      return refetch(range.split(',').map(Number));
    },
  };
  return { client, calls };
}

const collect = async (gen) => { const out = []; for await (const m of gen) out.push(m); return out; };

describe('fetchBySequence', () => {
  it('asks again only for numbers still in the folder after an expunge during the FETCH', async () => {
    // Five expected; 3 is left out (unparseable), 5 was expunged so the folder now holds 4.
    const { client, calls } = fakeClient({
      returned: [1, 2, 4], existsAfter: 4,
      refetch: async function* (ids) { for (const seq of ids) yield { seq, uid: 100 + seq, headers: Buffer.from(`Subject: h${seq}\r\nMessage-ID: <h${seq}@x>\r\n\r\n`) }; },
    });
    const got = await collect(fetchBySequence(client, '1:5', { uid: true, envelope: true }, [1, 2, 3, 4, 5]));
    expect(calls.map(c => c.range)).toEqual(['1:5', '3']);
    expect(calls[1]).toMatchObject({ headersOnly: true, opts: { uid: false } });
    expect(got.map(m => m.seq)).toEqual([1, 2, 4, 3]);
    expect(got[3].envelope.subject).toBe('h3');
  });

  it('asks nothing more when every missing number is past the end of the folder', async () => {
    const { client, calls } = fakeClient({ returned: [1, 2], existsAfter: 2, refetch: () => { throw new Error('not expected'); } });
    const got = await collect(fetchBySequence(client, '1:3', { uid: true, envelope: true }, [1, 2, 3]));
    expect(calls.map(c => c.range)).toEqual(['1:3']);
    expect(got.map(m => m.seq)).toEqual([1, 2]);
  });

  it('keeps what the first FETCH returned when the server refuses the second ask', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { client } = fakeClient({
        returned: [1, 3], existsAfter: 3,
        // eslint-disable-next-line require-yield
        refetch: async function* () { throw new Error('BAD Error in IMAP command FETCH: Invalid messageset'); },
      });
      const got = await collect(fetchBySequence(client, '1:3', { uid: true, envelope: true }, [1, 2, 3]));
      expect(got.map(m => m.seq)).toEqual([1, 3]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('Invalid messageset'));
    } finally {
      warn.mockRestore();
    }
  });

  it('still fails when the first FETCH fails', async () => {
    const client = {
      mailbox: { exists: 3 },
      // eslint-disable-next-line require-yield
      fetch: () => (async function* () { throw new Error('connection lost'); })(),
    };
    await expect(collect(fetchBySequence(client, '1:3', { uid: true }, [1, 2, 3]))).rejects.toThrow('connection lost');
  });
});
