import { describe, it, expect, vi } from 'vitest';
import { dmarcPassFor } from './spamParser.js';
import { sanitizeBimiSvg } from './bimiSvg.js';
import { warmBimiLogo, readCachedBimiLogo } from './senderBimi.js';

const svg = '<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 100 100"><defs><linearGradient id="g"><stop offset="0" stop-color="red"/></linearGradient></defs><rect width="100" height="100" fill="url(#g)"/></svg>';
describe('BIMI trust and images', () => {
  it('ignores opaque quoted values without accepting forged or malformed results', () => {
    const check = value => dmarcPassFor({ 'authentication-results': value }, 'mx.example', 'brand.example');
    expect(check('mx.example; spf=pass smtp.mailfrom="sender@example.com"; dmarc=pass header.from=brand.example')).toBe(true);
    expect(check('mx.example; spf=pass smtp.mailfrom="a\\"; dmarc=fail header.from=brand.example"; dmarc=pass header.from=brand.example')).toBe(true);
    expect(check('mx.example; spf=pass smtp.mailfrom="; dmarc=pass header.from=brand.example"')).toBe(false);
    expect(check('mx.example; dmarc=pass header.from="brand.example"')).toBe(false);
    expect(check('mx.example; dmarc=pass header.from=brand.example"suffix"')).toBe(false);
    expect(check('mx.example; dmarc=pass header.from="prefix"brand.example')).toBe(false);
    expect(check('mx.example; dmarc=pass header.from=brand.example; spf=pass smtp.mailfrom="unterminated')).toBe(false);
    expect(check('mx.example; dmarc=pass header.from=brand.example; dmarc=fail header.from=brand.example reason="x"')).toBe(false);
  });
  it('ignores valid XML comments and rejects malformed comments and declarations', async () => {
    const commented = `<!-- before -->${svg.replace('<defs>', '<!-- logo & fake <!DOCTYPE svg> --><defs>').replace('</svg>', '<!-- after --></svg>')}`;
    expect(await sanitizeBimiSvg(Buffer.from(commented))).not.toBeNull();
    for (const bad of [svg.replace('<defs>', '<!-- unclosed <defs>'), svg.replace('<defs>', '<!-- bad -- comment --><defs>'), '<!DOCTYPE svg [<!ENTITY x "x">]>' + svg]) {
      expect(await sanitizeBimiSvg(Buffer.from(bad))).toBeNull();
    }
  });
  it('requires an uncontested trusted domain-specific DMARC pass', () => {
    const pass = 'mx.example; dmarc=pass (verified) header.from=brand.example';
    expect(dmarcPassFor({ 'authentication-results': pass }, 'mx.example', 'brand.example')).toBe(true);
    expect(dmarcPassFor({ 'authentication-results': pass }, '', 'brand.example')).toBe(false);
    expect(dmarcPassFor({ 'authentication-results': pass }, 'other', 'brand.example')).toBe(false);
    expect(dmarcPassFor({ 'authentication-results': pass }, 'mx.example', 'other.example')).toBe(false);
    expect(dmarcPassFor({ 'authentication-results': 'mx.example; spf=pass (note; dmarc=pass header.from=brand.example)' }, 'mx.example', 'brand.example')).toBe(false);
    expect(dmarcPassFor({ 'authentication-results': `${pass}\nmx.example; dmarc=fail header.from=brand.example` }, 'mx.example', 'brand.example')).toBe(false);
  });
  it('rasterizes an allowlisted SVG and rejects active content', async () => {
    const image = await sanitizeBimiSvg(Buffer.from(svg));
    expect(image?.readUInt32BE(16)).toBe(128);
    for (const bad of [svg.replace('</svg>', '<script/></svg>'), svg.replace('<rect ', '<rect onload="x" '), svg.replace('tiny-ps', 'full'), svg.replace('100 100', '100 50'), '<!DOCTYPE svg>' + svg, svg.replace('url(#g)', 'url(https://evil.example/x)')]) {
      expect(await sanitizeBimiSvg(Buffer.from(bad))).toBeNull();
    }
  });
  it('preserves an unknown future cache entry without lookup or writes', async () => {
    const cache = { get: vi.fn(async () => JSON.stringify({ v: 2, data: 'future' })), set: vi.fn() };
    const resolve = vi.fn();
    expect((await readCachedBimiLogo('brand.example', { cache })).kind).toBe('miss');
    expect(await warmBimiLogo('brand.example', { cache, resolve })).toBe(false);
    expect(resolve).not.toHaveBeenCalled();
    expect(cache.set).not.toHaveBeenCalled();
  });
  it('rasterizes safe Tiny PS text and clip paths', async () => {
    const logo = svg.replace('<rect width', '<clipPath id="clip"><circle cx="50" cy="50" r="40"/></clipPath><text x="10" y="50" clip-path="url(#clip)"><tspan>Brand</tspan></text><rect width');
    expect(await sanitizeBimiSvg(Buffer.from(logo))).not.toBeNull();
    expect(await sanitizeBimiSvg(Buffer.from(logo.replace('url(#clip)', 'url(https://evil.example/x)')))).toBeNull();
  });
  it('warms once and reads cold, negative and corrupt cache without network', async () => {
    const values = new Map();
    const cache = { get: vi.fn(async k => values.get(k)), set: vi.fn(async (k, v) => { values.set(k, v); return 'OK'; }) };
    const resolve = vi.fn(async () => [['v=BIMI1; l=https://brand.example/logo.svg']]);
    const fetchImpl = vi.fn(async () => ({ status: 200, body: [Buffer.from(svg)] }));
    expect((await readCachedBimiLogo('brand.example', { cache })).kind).toBe('miss');
    expect(await warmBimiLogo('brand.example', { cache, resolve, fetchImpl })).toBe(true);
    expect((await readCachedBimiLogo('brand.example', { cache })).kind).toBe('image');
    await warmBimiLogo('brand.example', { cache, resolve, fetchImpl });
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(cache.set.mock.calls[0][2].EX).toBe(604800);
    values.set([...values.keys()][0], 'broken');
    expect((await readCachedBimiLogo('brand.example', { cache })).kind).toBe('miss');
    expect(resolve).toHaveBeenCalledTimes(1);
  });
});

describe('BIMI cache miss policy', () => {
  it.each([
    ['no record', async () => [], 21600],
    ['two records', async () => [['v=BIMI1; l=https://a.example/x'], ['v=BIMI1; l=https://b.example/x']], 21600],
    ['insecure URL', async () => [['v=BIMI1; l=http://a.example/x']], 21600],
    ['credentials', async () => [['v=BIMI1; l=https://x:y@a.example/x']], 21600],
    ['timeout', async () => { throw new Error('timeout'); }, 300],
  ])('%s', async (_name, resolve, ttl) => {
    const cache = { get: vi.fn(async () => null), set: vi.fn(async () => {}) };
    const fetchImpl = vi.fn();
    expect(await warmBimiLogo('brand.example', { cache, resolve, fetchImpl })).toBe(false);
    expect(cache.set.mock.calls[0][2].EX).toBe(ttl);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});


it('accepts predefined text escapes and rejects unsafe references', async () => {
  expect(await sanitizeBimiSvg(Buffer.from(svg.replace('<defs>', '<title>AT&amp;T</title><defs>')))).not.toBeNull();
  for (const text of ['&#38;', '&foo;']) expect(await sanitizeBimiSvg(Buffer.from(svg.replace('<defs>', `<title>${text}</title><defs>`)))).toBeNull();
  for (const value of ['A&amp;B', 'A"B', 'A&B']) expect(await sanitizeBimiSvg(Buffer.from(svg.replace('id="g"', `id='${value}'`)))).toBeNull();
});

it.each(['{"v":1,"kind":"miss"}', '{"v":2,"kind":"image"}'])('does not overwrite a live old or unknown entry', async value => {
  const cache = { get: vi.fn(async () => value), set: vi.fn() };
  const resolve = vi.fn();
  expect(await warmBimiLogo('brand.example', { cache, resolve })).toBe(false);
  expect(resolve).not.toHaveBeenCalled();
  expect(cache.set).not.toHaveBeenCalled();
});

it('accepts bounded square intrinsic lengths without a viewBox', async () => {
  const logo = `<?xml version="1.0"?>
<svg width="400px" height="400px" xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" zoomAndPan="disable" externalResourcesRequired="false"><title>Example, Inc.</title><desc>Logo for Example, Inc.</desc><rect x="1" y="1" width="399" height="399" fill="teal" stroke="gray" stroke-width="9"/><circle cx="200" cy="200" r="125" fill="white" stroke="black" stroke-width="2"/><polyline fill="gray" stroke="silver" stroke-width="9" points="40,30 25,40 100,330 310,270 290,250 120,300 40,26"/></svg>`;
  expect(await sanitizeBimiSvg(Buffer.from(logo))).not.toBeNull();
  expect(await sanitizeBimiSvg(Buffer.from(logo.replace('externalResourcesRequired="false"', 'externalResourcesRequired="true"')))).toBeNull();
  expect(await sanitizeBimiSvg(Buffer.from(logo.replace('fill="teal"', 'fill="url(https://evil.example/logo)"')))).toBeNull();
  for (const dimensions of ['width="0" height="0"', 'width="100" height="50"', 'width="1e999" height="1e999"', 'width="1000000" height="1000000"', 'width="100%" height="100%"']) {
    expect(await sanitizeBimiSvg(Buffer.from(svg.replace('viewBox="0 0 100 100"', dimensions)))).toBeNull();
  }
});
