import { describe, it, expect, vi } from 'vitest';
vi.mock('../services/db.js', () => ({ query: vi.fn() }));
vi.mock('../middleware/auth.js', () => ({ requireAuth: (_req, _res, next) => next() }));
vi.mock('../index.js', () => ({ imapManager: {} }));
import { createBimiHandler } from './mail.js';

const message = { from_email: 'news@brand.example', bimi_domain: 'brand.example', bimi_authserv_id: 'mx.example', trusted_authserv_id: 'mx.example' };
async function request(row, preferences = { senderFavicons: true }) {
  const readLogo = vi.fn(async () => ({ kind: 'image', bytes: Buffer.from('png') }));
  const findMessage = vi.fn(async () => row);
  const handler = createBimiHandler({ queryFn: async () => ({ rows: [{ preferences }] }), findMessage, readLogo });
  const res = { code: 200, headers: {}, set(value) { Object.assign(this.headers, value); return this; }, status(code) { this.code = code; return this; }, end() { return this; }, send(body) { this.body = body; return this; } };
  await handler({ params: { id: '01234567-89ab-cdef-0123-456789abcdef' }, session: { userId: 'owner' } }, res);
  return { res, readLogo, findMessage };
}
describe('cached BIMI route', () => {
  it('serves an eligible image with private headers and owner scoped lookup', async () => {
    const { res, findMessage } = await request(message);
    expect(res.code).toBe(200);
    expect(res.headers['Cache-Control']).toBe('private, no-store');
    expect(findMessage.mock.calls[0][0]).toBe('owner');
    expect(findMessage.mock.calls[0][2].live).toBe(true);
  });
  it.each([null, { ...message, bimi_domain: null }, { ...message, trusted_authserv_id: '' }, { ...message, trusted_authserv_id: 'other' }, { ...message, from_email: 'a@other.example' }, { ...message, bimi_authserv_id: '' }])('rejects missing or mismatched provenance', async row => {
    const { res, readLogo } = await request(row);
    expect(res.code).toBe(404);
    expect(readLogo).not.toHaveBeenCalled();
  });
  it('requires explicit opt-in', async () => {
    const { res } = await request(message, {});
    expect(res.code).toBe(404);
  });
  it('honors the disabled sender image preference', async () => {
    const { res, readLogo } = await request(message, { senderFavicons: false });
    expect(res.code).toBe(404);
    expect(readLogo).not.toHaveBeenCalled();
  });
});
