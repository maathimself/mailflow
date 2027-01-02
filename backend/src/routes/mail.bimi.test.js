import { beforeEach, describe, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import dns from 'node:dns';
import net from 'node:net';

vi.mock('../services/db.js', () => ({ query: vi.fn() }));
vi.mock('../middleware/auth.js', () => ({ requireAuth: (req, _res, next) => { req.session = { userId: 'user' }; next(); } }));
vi.mock('../index.js', () => ({ imapManager: {} }));
vi.mock('../services/ownership.js', async importOriginal => ({ ...await importOriginal(), findOwnedMessage: vi.fn() }));
vi.mock('../services/kvStore.js', () => ({ kv: { get: vi.fn(), set: vi.fn(), pExpire: vi.fn() } }));
import router from './mail.js';
import { findOwnedMessage } from '../services/ownership.js';
import { kv } from '../services/kvStore.js';
import { bimiScope } from '../services/senderBimi.js';

const handler = router.stack.find(layer => layer.route?.path === '/messages/:id/bimi').route.stack[0].handle;
const id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const base = { account_id: 'account', bimi_logo: `${'a'.repeat(32)}.${bimiScope('mx.trusted.example', 'news@brand.example')}`, from_email: 'news@brand.example', bimi_logos: true, trusted_authserv_id: 'mx.trusted.example' };
const response = () => ({ statusCode: 200, headers: {}, status(code) { this.statusCode = code; return this; }, set(headers) { Object.assign(this.headers, headers); return this; }, send(body) { this.body = body; return this; }, end() { return this; } });

describe('message BIMI endpoint', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    findOwnedMessage.mockResolvedValue({ ...base });
    kv.get.mockResolvedValue((await sharp({ create: { width: 128, height: 128, channels: 3, background: 'red' } }).png().toBuffer()).toString('base64'));
  });
  it('serves a PNG for a live owned message of an enabled account', async () => {
    const res = response();
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const lookupSpy = vi.spyOn(dns, 'lookup');
    const resolveSpy = vi.spyOn(dns, 'resolve');
    const connectSpy = vi.spyOn(net.Socket.prototype, 'connect');
    try {
      await handler({ params: { id }, session: { userId: 'user' } }, res);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(lookupSpy).not.toHaveBeenCalled();
      expect(resolveSpy).not.toHaveBeenCalled();
      expect(connectSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
      lookupSpy.mockRestore();
      resolveSpy.mockRestore();
      connectSpy.mockRestore();
    }
    expect(findOwnedMessage).toHaveBeenCalledWith('user', id, expect.objectContaining({ live: true, enabledAccount: true }));
    expect(res.statusCode).toBe(200);
    expect(kv.pExpire).toHaveBeenCalledWith(`bimi-logo:v1:account:${'a'.repeat(32)}`, 2592000000);
    expect(res.headers).toMatchObject({ 'Content-Type': 'image/png', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox", 'Cache-Control': 'private, no-store' });
    expect(Buffer.isBuffer(res.body)).toBe(true);
  });
  it('serves the valid cached image if refreshing expiry fails', async () => {
    kv.pExpire.mockRejectedValueOnce(new Error('cache unavailable'));
    const res = response();
    await handler({ params: { id }, session: { userId: 'user' } }, res);
    expect(res.statusCode).toBe(200);
    expect(Buffer.isBuffer(res.body)).toBe(true);
  });
  it.each(['bad id', 'unowned', 'unmarked', 'disabled', 'no trust', 'changed trust', 'changed from', 'expired', 'corrupt', 'noncanonical'])('returns an empty 404 for %s', async kind => {
    const row = { ...base };
    if (kind === 'unowned') findOwnedMessage.mockResolvedValue(null);
    if (kind === 'unmarked') row.bimi_logo = null;
    if (kind === 'disabled') row.bimi_logos = false;
    if (kind === 'no trust') row.trusted_authserv_id = null;
    if (kind === 'changed trust') row.trusted_authserv_id = 'other.example';
    if (kind === 'changed from') row.from_email = 'other@brand.example';
    if (kind !== 'unowned') findOwnedMessage.mockResolvedValue(row);
    if (kind === 'expired') kv.get.mockResolvedValue(null);
    if (kind === 'corrupt') kv.get.mockResolvedValue(Buffer.from('not png').toString('base64'));
    if (kind === 'noncanonical') kv.get.mockResolvedValue((await kv.get()) + '!');
    const res = response();
    await handler({ params: { id: kind === 'bad id' ? 'bad' : id }, session: { userId: 'user' } }, res);
    expect(res.statusCode).toBe(404);
    expect(kv.pExpire).not.toHaveBeenCalled();
    expect(res.body).toBeUndefined();
  });
});
