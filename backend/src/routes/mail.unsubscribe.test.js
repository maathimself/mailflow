import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// POST /messages/:id/unsubscribe: unsubscribed_at is written only when a one-click POST succeeded.
// URL and mailto results are handed to the frontend to complete, so they must not mark the message.
const safe = vi.hoisted(() => ({ fetch: vi.fn() }));
const message = vi.hoisted(() => ({ value: null }));
vi.mock('../services/safeFetch.js', () => ({ safeFetch: safe.fetch }));
vi.mock('../services/hostValidation.js', async (importOriginal) => ({
  ...(await importOriginal()),
  validateHost: vi.fn(() => Promise.resolve(null)),
}));
vi.mock('../services/db.js', () => ({ query: vi.fn(() => Promise.resolve({ rows: [], rowCount: 0 })) }));
vi.mock('../middleware/auth.js', () => ({
  requireAuth: (req, _res, next) => { req.session = { userId: 'owner' }; next(); },
}));
vi.mock('../index.js', () => ({ imapManager: new Proxy({}, { get: () => vi.fn(() => Promise.resolve(undefined)) }) }));
vi.mock('../services/ownership.js', async (importOriginal) => ({
  ...(await importOriginal()),
  findOwnedMessage: vi.fn(() => Promise.resolve(message.value)),
}));

import express from 'express';
import mailRoutes from './mail.js';
import { query } from '../services/db.js';

const MESSAGE_ID = 'b2b2b2b2-2222-4222-8222-b2b2b2b2b2b2';
const HTTPS = 'https://lists.example/unsub?id=42';
const MAILTO = 'mailto:list-off@example.com?subject=unsubscribe';

let server, base;
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/mail', mailRoutes);
  await new Promise(r => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}/api/mail`;
});
afterAll(() => new Promise(r => server.close(r)));

beforeEach(() => {
  query.mockClear();
  safe.fetch.mockReset();
});

async function unsubscribe(header, post) {
  message.value = { list_unsubscribe: header, list_unsubscribe_post: post };
  const res = await fetch(`${base}/messages/${MESSAGE_ID}/unsubscribe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
    body: '{}',
  });
  return { status: res.status, json: await res.json() };
}

const marksUnsubscribed = () => query.mock.calls.some(([sql]) => /SET unsubscribed_at/.test(sql));

describe('POST /messages/:id/unsubscribe', () => {
  it('marks the message when the one-click POST succeeds', async () => {
    safe.fetch.mockResolvedValue({ ok: true, status: 200 });
    const out = await unsubscribe(`<${HTTPS}>`, 'List-Unsubscribe=One-Click');
    expect(out).toEqual({ status: 200, json: { ok: true, type: 'one-click' } });
    expect(marksUnsubscribed()).toBe(true);
  });

  it('does not mark the message when one-click fails and only a URL is left', async () => {
    safe.fetch.mockResolvedValue({ ok: false, status: 500 });
    const out = await unsubscribe(`<${HTTPS}>`, 'List-Unsubscribe=One-Click');
    expect(out.json).toEqual({ ok: true, type: 'url', url: HTTPS, mailto: null });
    expect(marksUnsubscribed()).toBe(false);
  });

  it('does not mark the message for a mailto-only sender and sends nothing itself', async () => {
    const out = await unsubscribe(`<${MAILTO}>`, null);
    expect(out.json).toEqual({ ok: true, type: 'mailto', url: null, mailto: MAILTO });
    expect(safe.fetch).not.toHaveBeenCalled();
    expect(marksUnsubscribed()).toBe(false);
  });

  it('refuses when the header has no usable https or mailto option', async () => {
    const out = await unsubscribe('<http://plain.example/unsub>', null);
    expect(out).toEqual({ status: 400, json: { error: 'No usable unsubscribe option' } });
    expect(marksUnsubscribed()).toBe(false);
  });
});
