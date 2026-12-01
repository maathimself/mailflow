import { describe, it, expect, vi, beforeEach } from 'vitest';
vi.mock('./db.js', () => ({ query: vi.fn() }));
import { query } from './db.js';
import { noteBimi } from './senderBimi.js';

const account = { id: 'account', user_id: 'owner', trusted_authserv_id: 'MX.EXAMPLE' };
const parsed = { fromEmail: 'news@brand.example', parsedHeaders: { 'authentication-results': 'mx.example; dmarc=pass header.from=brand.example' } };
beforeEach(() => { query.mockReset(); });
describe('BIMI ingest', () => {
  it('records trusted provenance and honors disabled sender images', async () => {
    query.mockResolvedValueOnce({ rowCount: 1 }).mockResolvedValueOnce({ rows: [{ preferences: { senderFavicons: false } }] });
    await noteBimi(account, 'message', parsed);
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[0][1]).toEqual(['brand.example', 'mx.example', 'message', 'account']);
  });
  it.each([{}, { senderFavicons: false }, { senderFavicons: true }])('warms only on explicit opt-in: %j', async preferences => {
    const warm = vi.fn();
    query.mockResolvedValueOnce({ rowCount: 1 }).mockResolvedValueOnce({ rows: [{ preferences }] });
    await noteBimi(account, 'message', parsed, { warm });
    expect(warm).toHaveBeenCalledTimes(preferences.senderFavicons === true ? 1 : 0);
  });
  it('does not query for untrusted or mismatched headers', async () => {
    await noteBimi({ ...account, trusted_authserv_id: '' }, 'message', parsed);
    await noteBimi(account, 'message', { ...parsed, fromEmail: 'a@other.example' });
    expect(query).not.toHaveBeenCalled();
  });
});
