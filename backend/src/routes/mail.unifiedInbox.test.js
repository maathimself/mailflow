import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../services/db.js', () => ({ query: vi.fn() }));
vi.mock('../middleware/auth.js', () => ({
  requireAuth: (req, _res, next) => {
    req.session = { userId: 'user-1' };
    next();
  },
}));
vi.mock('../index.js', () => ({ imapManager: {} }));

import express from 'express';
import mailRoutes from './mail.js';
import { query } from '../services/db.js';

function buildApp() {
  const app = express();
  app.use('/api/mail', mailRoutes);
  return app;
}

describe('GET /api/mail/unread-counts scheduled (#543)', () => {
  let server;
  let base;
  beforeAll(async () => {
    await new Promise(resolve => { server = buildApp().listen(0, resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => { await new Promise(resolve => server.close(resolve)); });
  beforeEach(() => { query.mockReset(); });

  it('counts the user\'s pending scheduled messages and those that need attention', async () => {
    query.mockImplementation(async sql => (/FROM scheduled_messages/.test(sql)
      ? { rows: [{ pending: 3, attention: 1 }] }
      : { rows: [] }));
    const body = await (await fetch(`${base}/api/mail/unread-counts`)).json();
    expect(body.scheduled).toEqual({ pending: 3, attention: 1 });
    const [sql, params] = query.mock.calls.find(([s]) => /FROM scheduled_messages/.test(s));
    expect(sql).toMatch(/WHERE user_id = \$1/);
    // A deleted message waiting out its restore window counts in neither.
    expect(sql).not.toMatch(/cancelled/);
    expect(params).toEqual(['user-1']);
  });

  it('reports none rather than failing the counts', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    query.mockImplementation(async sql => {
      if (/FROM scheduled_messages/.test(sql)) throw new Error('down');
      return { rows: [] };
    });
    const res = await fetch(`${base}/api/mail/unread-counts`);
    expect(res.status).toBe(200);
    expect((await res.json()).scheduled).toEqual({ pending: 0, attention: 0 });
  });
});

describe('GET /api/mail/messages validation', () => {
  let server;
  let base;

  beforeAll(async () => {
    await new Promise(resolve => {
      server = buildApp().listen(0, resolve);
    });
    base = `http://127.0.0.1:${server.address().port}`;
  });

  afterAll(async () => {
    await new Promise(resolve => server.close(resolve));
  });

  beforeEach(() => {
    query.mockReset();
  });

  it('rejects invalid unreadFirst values before querying', async () => {
    query.mockResolvedValue({ rows: [] });
    for (const value of ['tru', '', 'TRUE']) {
      expect((await fetch(`${base}/api/mail/messages?unreadFirst=${value}`)).status).toBe(400);
    }
    expect(query).not.toHaveBeenCalled();
  });

  it('accepts absent and boolean unreadFirst values', async () => {
    query.mockResolvedValue({ rows: [] });
    for (const queryString of ['', '?unreadFirst=true', '?unreadFirst=false']) {
      expect((await fetch(`${base}/api/mail/messages${queryString}`)).status).toBe(200);
    }
  });

  it('rejects malformed aggregate requests before querying', async () => {
    const account = '11111111-1111-4111-8111-111111111111';
    for (const params of [
      { targets: '{' }, { targets: '{}' }, { targets: JSON.stringify([[account, '']]) },
      { targets: JSON.stringify([[account, 'Sent'], [account, 'Other']]) },
      { targets: JSON.stringify([['bad', 'Sent']]) }, { starred: 'yes' },
      { targets: '[]', starred: 'true' },
      { targets: '[]', accountId: 'bad' }, { starred: 'true', accountId: 'bad' },
    ]) {
      const response = await fetch(`${base}/api/mail/messages?${new URLSearchParams(params)}`);
      expect(response.status).toBe(400);
    }
    expect(query).not.toHaveBeenCalled();
  });

  it('does not reject an invalid accountId outside aggregate requests', async () => {
    query.mockResolvedValueOnce({ rows: [{ id: 'included' }] })
      .mockResolvedValueOnce({ rows: [{ n: 1 }] })
      .mockResolvedValueOnce({ rows: [{ id: 'message', folder: 'INBOX' }] });
    const response = await fetch(`${base}/api/mail/messages?accountId=bad`);
    expect(response.status).toBe(200);
  });
});

describe('GET /api/mail/unread-counts unified total', () => {
  let server;
  let base;

  beforeAll(async () => {
    await new Promise(resolve => {
      server = buildApp().listen(0, resolve);
    });
    base = `http://127.0.0.1:${server.address().port}`;
  });

  afterAll(async () => {
    await new Promise(resolve => server.close(resolve));
  });

  beforeEach(() => {
    query.mockReset();
  });

  it('keeps per-account counts but omits opted-out accounts from the unified total', async () => {
    query.mockResolvedValueOnce({
      rows: [
        { account_id: 'included', count: '2', server_counts_at: new Date(), server_count_revision: '1', include_in_unified_inbox: true },
        { account_id: 'excluded', count: '5', server_counts_at: new Date(), server_count_revision: '2', include_in_unified_inbox: false },
      ],
    });

    const response = await fetch(`${base}/api/mail/unread-counts`);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      complete: true,
      total: 2,
      byAccount: { included: 2, excluded: 5 },
    });
  });

  it('preserves unknown, empty, and stale counts distinctly, with user-scoped uncached responses', async () => {
    query.mockResolvedValueOnce({ rows: [
      { account_id: 'unknown', count: null },
      { account_id: 'empty', count: '0', server_counts_at: new Date(), server_count_revision: '2' },
      { account_id: 'offline', count: '3', server_counts_at: new Date(), server_count_revision: '3', status_attempt_revision: '4', status_error: 'offline' },
    ] });
    const response = await fetch(`${base}/api/mail/unread-counts`);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toMatchObject({ total: 3, complete: false,
      byAccount: { unknown: null, empty: 0, offline: 3 },
      snapshots: { unknown: { known: false, stale: true }, empty: { known: true, stale: false }, offline: { stale: true, attemptRevision: '4' } } });
    expect(query.mock.calls[0][1]).toEqual(['user-1']);
    expect(query.mock.calls[0][0]).toContain('LEFT JOIN folders');
    expect(query.mock.calls[0][0]).not.toContain('FROM messages');
  });

  // The Snoozed view (#269) shows in the sidebar only while something is snoozed.
  it('says how many messages are snoozed, live snoozes in enabled accounts only', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ account_id: 'a', count: '1', server_counts_at: new Date(), server_count_revision: '1' }] })
      .mockResolvedValueOnce({ rows: [{ n: 3 }] });
    const body = await (await fetch(`${base}/api/mail/unread-counts`)).json();
    expect(body.snoozed).toBe(3);
    const [sql, params] = query.mock.calls[1];
    expect(params).toEqual(['user-1']);
    expect(sql).toContain('a.enabled');
    expect(sql).toContain('m.folder = sm.snoozed_folder');
  });

  it('still answers the counts when the snoozed count fails', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ account_id: 'a', count: '1', server_counts_at: new Date(), server_count_revision: '1' }] })
      .mockRejectedValueOnce(new Error('db hiccup'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const res = await fetch(`${base}/api/mail/unread-counts`);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ total: 1, snoozed: 0 });
    } finally {
      warn.mockRestore();
    }
  });

  it('uses only opted-in accounts for unified category counts', async () => {
    query
      .mockResolvedValueOnce({
        rows: [
          { id: 'included', include_in_unified_inbox: true },
          { id: 'excluded', include_in_unified_inbox: false },
        ],
      })
      .mockResolvedValueOnce({
        rows: [{ category: 'primary', unread_count: 2 }],
      });

    const response = await fetch(`${base}/api/mail/category-counts`);

    expect(response.status).toBe(200);
    expect(query.mock.calls[1][1]).toEqual([['included']]);
  });

  it('uses only opted-in accounts when expanding a unified thread', async () => {
    query
      .mockResolvedValueOnce({
        rows: [
          { id: 'included', include_in_unified_inbox: true },
          { id: 'excluded', include_in_unified_inbox: false },
        ],
      })
      .mockResolvedValueOnce({ rows: [] });

    const response = await fetch(`${base}/api/mail/thread/thread-1?unified=true`);

    expect(response.status).toBe(200);
    expect(query.mock.calls[1][1][0]).toEqual(['included']);
  });
});
