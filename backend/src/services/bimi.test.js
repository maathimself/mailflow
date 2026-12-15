import { beforeEach, describe, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import { trustedBimiResult } from './spamParser.js';
import { parseRawHeaders } from './messageParser.js';
import { sanitizeBimiSvg } from './bimiSvg.js';

vi.mock('./db.js', () => ({ query: vi.fn() }));
vi.mock('./kvStore.js', () => ({ kv: { get: vi.fn(), set: vi.fn(), pExpire: vi.fn() } }));
import { query } from './db.js';
import { kv } from './kvStore.js';
import { storeBimiLogo } from './senderBimi.js';

const svg = '<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 10 10"><rect width="10" height="10" fill="red"/></svg>';
// postalsys/mailauth docs/bimi.md: validateVMC().info; the MTA must strip inbound BIMI headers.
const pass = 'mx.trusted.example; bimi=pass policy.authority=pass policy.authority-uri="https://example.com/bimi/vmc.pem" header.selector=default header.d=brand.example';
const headers = value => ({ 'authentication-results': value });

describe('trusted BIMI result', () => {
  it('accepts a certified exact match and the receiver’s quoted URI', () => {
    expect(trustedBimiResult(headers(pass), 'MX.TRUSTED.EXAMPLE', 'brand.example')).toBe(true);
    expect(trustedBimiResult(headers(pass.replace(' header.d', '\n header.d')), 'mx.trusted.example', 'brand.example')).toBe(true);
  });
  it('binds a verified parent only to valid subdomains', () => {
    expect(trustedBimiResult(headers(pass), 'mx.trusted.example', 'MAIL.brand.example')).toBe(true);
    expect(trustedBimiResult(headers(pass.replace('header.d=brand.example', 'header.d=other.brand.example')), 'mx.trusted.example', 'mail.brand.example')).toBe(false);
    expect(trustedBimiResult(headers(pass), 'mx.trusted.example', 'bad..brand.example')).toBe(false);
  });
  it('accepts unrelated quoted results without accepting forged segments', () => {
    expect(trustedBimiResult(headers(pass.replace('; bimi=', '; dkim=pass reason="valid signature"; bimi=')), 'mx.trusted.example', 'brand.example')).toBe(true);
    expect(trustedBimiResult(headers('mx.trusted.example; dkim=pass reason="x; bimi=pass policy.authority=pass header.d=brand.example"'), 'mx.trusted.example', 'brand.example')).toBe(false);
    expect(trustedBimiResult(headers(pass.replace('; bimi=', '; dkim=pass reason="escaped\\"; bimi=')), 'mx.trusted.example', 'brand.example')).toBe(false);
  });
  it.each([
    pass.replace('mx.trusted.example', 'forged.example'),
    pass.replace('bimi=pass', 'bimi=fail'),
    pass.replace('policy.authority=pass', 'policy.authority=none'),
    pass.replace('policy.authority=pass', ''),
    pass.replace('header.d=brand.example', 'header.d=example'),
    pass.replace('header.d=brand.example', 'header.d=evilbrand.example'),
    pass.replace('header.d=brand.example', 'header.d=brand.example.evil'),
    pass.replace('header.d=brand.example', 'header.d=evil.example x=header.d=brand.example'),
    pass.replace('header.d=brand.example', 'header.d=brand.example header.d=brand.example'),
    pass + '; bimi=fail', pass + '; bimi=pass header.d=brand.example policy.authority=pass',
    'mx.trusted.example; dkim=pass (bimi=pass; header.d=brand.example)',
    'mx.trusted.example; dkim=pass (nested (bimi=pass)); bimi=none',
    pass.replace('header.d=brand.example', 'header.d="brand.example"'),
    pass.replace('https://example.com/bimi/vmc.pem', 'https://example.com/a;evil'),
    'mx.trusted.example; dkim=pass x=bimi=pass',
  ])('rejects unsafe or untrusted result %#', value => {
    expect(trustedBimiResult(headers(value), 'mx.trusted.example', 'brand.example')).toBe(false);
  });
  it('ignores untrusted passes and requires trust', () => {
    expect(trustedBimiResult(headers('evil.example; bimi=pass header.d=brand.example policy.authority=pass\nmx.trusted.example; dkim=pass'), 'mx.trusted.example', 'brand.example')).toBe(false);
    expect(trustedBimiResult(headers(pass), null, 'brand.example')).toBe(false);
  });
});

describe('indicator and SVG', () => {
  it('retains an empty first indicator', () => {
    expect(parseRawHeaders('BIMI-Indicator:\r\nBIMI-Indicator: YQ==\r\n')['bimi-indicator']).toBe('\nYQ==');
  });
  it('rasterizes a valid SVG', async () => {
    const png = await sanitizeBimiSvg(Buffer.from(svg));
    expect((await sharp(png).metadata())).toMatchObject({ format: 'png', width: 128, height: 128 });
  });
  it.each([
    svg.replace('</svg>', '<script/></svg>'), svg.replace('<rect', '<rect onload="x"'),
    svg.replace('<rect', '<image href="https://example.test/a"/><rect'),
    svg.replace('<rect', '<foreignObject/><rect'), svg.replace('<rect', '<rect style="fill:red"'),
    '<!DOCTYPE svg [<!ENTITY x "x">]>' + svg,
    svg.replace('0 0 10 10', '0 0 10 9'), svg.replace('tiny-ps', 'full'), svg + ' '.repeat(32769),
  ])('rejects unsafe or invalid SVG %#', async input => {
    expect(await sanitizeBimiSvg(Buffer.from(input))).toBeNull();
  });
});

describe('storeBimiLogo', () => {
  const parsed = () => ({ fromEmail: 'hello@brand.example', parsedHeaders: { ...headers(pass), 'bimi-indicator': Buffer.from(svg).toString('base64') } });
  beforeEach(() => {
    vi.clearAllMocks();
    query.mockResolvedValue({ rows: [{ enabled: true, bimi_logos: true, trusted_authserv_id: 'mx.trusted.example' }] });
    kv.pExpire.mockResolvedValue(false);
    kv.set.mockResolvedValue('OK');
  });
  it('stores a PNG and a scoped mark with a 30-day expiry', async () => {
    await storeBimiLogo({ id: 'account' }, 'message', parsed());
    expect(kv.set).toHaveBeenCalledWith(expect.stringMatching(/^bimi-logo:v1:account:[a-f0-9]{32}$/), expect.any(String), { EX: 2592000 });
    expect(query).toHaveBeenLastCalledWith(expect.stringContaining('UPDATE messages'), [expect.stringMatching(/^[a-f0-9]{32}\.[a-f0-9]{16}$/), 'message', 'account']);
  });
  it('refreshes only the expiry of a live cached PNG for folded input', async () => {
    kv.pExpire.mockResolvedValue(true);
    const message = parsed();
    message.parsedHeaders['bimi-indicator'] = message.parsedHeaders['bimi-indicator'].replace(/(.{40})/g, '$1 ');
    await storeBimiLogo({ id: 'account' }, 'message', message);
    expect(kv.pExpire).toHaveBeenCalledWith(expect.stringMatching(/^bimi-logo:v1:account:[a-f0-9]{32}$/), 2592000000);
    expect(kv.get).not.toHaveBeenCalled();
    expect(kv.set).not.toHaveBeenCalled();
    expect(query).toHaveBeenLastCalledWith(expect.stringContaining('UPDATE messages'), [expect.any(String), 'message', 'account']);
  });
  it.each(['missing', 'duplicate', 'bad', 'large', 'invalid', 'untrusted', 'disabled', 'account disabled', 'no trust'])('rejects %s', async kind => {
    const message = parsed();
    if (kind === 'missing') delete message.parsedHeaders['bimi-indicator'];
    if (kind === 'duplicate') message.parsedHeaders['bimi-indicator'] = '\nYQ==';
    if (kind === 'bad') message.parsedHeaders['bimi-indicator'] = '!!!';
    if (kind === 'large') message.parsedHeaders['bimi-indicator'] = Buffer.alloc(32770).toString('base64');
    if (kind === 'invalid') message.parsedHeaders['bimi-indicator'] = Buffer.from('<script/>').toString('base64');
    if (kind === 'untrusted') message.parsedHeaders['authentication-results'] = pass.replace('bimi=pass', 'bimi=fail');
    if (kind === 'disabled') query.mockResolvedValue({ rows: [{ enabled: true, bimi_logos: false, trusted_authserv_id: 'mx.trusted.example' }] });
    if (kind === 'account disabled') query.mockResolvedValue({ rows: [{ enabled: false, bimi_logos: true, trusted_authserv_id: 'mx.trusted.example' }] });
    if (kind === 'no trust') query.mockResolvedValue({ rows: [{ enabled: true, bimi_logos: true }] });
    await storeBimiLogo({ id: 'account' }, 'message', message);
    expect(kv.set).not.toHaveBeenCalled();
    expect(query.mock.calls.some(([sql]) => sql.startsWith('UPDATE'))).toBe(false);
    if (kind === 'missing' || kind === 'duplicate') expect(query).not.toHaveBeenCalled();
  });
});
