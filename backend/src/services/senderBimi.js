import crypto from 'node:crypto';
import { Resolver } from 'node:dns/promises';
import sharp from 'sharp';
import { kv } from './kvStore.js';
import { query } from './db.js';
import { normalizeSenderDomain, readBodyLimited, validateSquarePng } from './senderFavicon.js';
import { safeFetch } from './safeFetch.js';
import { createUserLimiter } from './imageProxy.js';
import { sanitizeBimiSvg } from './bimiSvg.js';
import { dmarcPassFor, normalizeAuthservId } from './spamParser.js';

const inflight = new Map();
const limit = createUserLimiter(2);
const keyFor = domain => `sender-bimi:v1:${crypto.createHash('sha256').update(domain).digest('hex')}`;
const miss = () => ({ kind: 'miss' });
export function domainOf(email) {
  if (typeof email !== 'string') return null;
  const parts = email.trim().split('@');
  return parts.length === 2 && parts[0] ? normalizeSenderDomain(parts[1]) : null;
}
async function parseCache(value) {
  try {
    if (typeof value !== 'string' || value.length > 90000) return null;
    const entry = JSON.parse(value);
    if (entry.v !== 1) return null;
    if (entry.kind === 'miss') return miss();
    if (entry.kind === 'image' && typeof entry.pngBase64 === 'string' && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(entry.pngBase64)) {
      const bytes = Buffer.from(entry.pngBase64, 'base64');
      if (bytes.length <= 65536 && validateSquarePng(bytes, 128) && bytes.readUInt32BE(16) === 128) {
        await sharp(bytes, { limitInputPixels: 128 * 128, failOn: 'error' }).raw().toBuffer();
        return { kind: 'image', bytes };
      }
    }
  } catch { /* corrupt cache */ }
  return null;
}
export async function readCachedBimiLogo(domain, { cache = kv } = {}) {
  const normalized = normalizeSenderDomain(domain);
  if (!normalized) return miss();
  try { return await parseCache(await cache.get(keyFor(normalized))) || miss(); } catch { return miss(); }
}
function logoUrl(records) {
  const matches = records.map(parts => parts.join('')).filter(record => /^\s*v\s*=\s*BIMI1\s*(?:;|$)/i.test(record));
  if (matches.length !== 1) return null;
  const fields = matches[0].split(';').map(s => s.trim());
  const locations = fields.filter(s => /^l\s*=/i.test(s));
  if (locations.length !== 1) return null;
  const value = locations[0].replace(/^l\s*=\s*/i, '').trim();
  if (!value || value.length > 2048) return null;
  try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password ? url.href : null; } catch { return null; }
}
async function lookup(domain, { resolve, fetchImpl, sanitize }) {
  try {
    const records = await resolve(`default._bimi.${domain}`);
    const url = logoUrl(records);
    if (!url) return { result: miss(), ttl: 21600 };
    const response = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(8000) }, { blockReserved: true });
    if (response.status !== 200) { try { await response.body?.cancel?.(); } catch { /* ignored */ } return { result: miss(), ttl: response.status >= 500 ? 300 : 21600 }; }
    const bytes = await readBodyLimited(response.body, 32768);
    const png = await sanitize(bytes);
    return png ? { result: { kind: 'image', bytes: png }, ttl: 604800 } : { result: miss(), ttl: 21600 };
  } catch (error) {
    const definitive = ['ENODATA', 'ENOTFOUND', 'ERR_BODY_TOO_LARGE', 'ERR_BLOCKED_PRIVATE_IP', 'ERR_INSECURE_TRANSPORT'].includes(error?.code) || error?.cause?.code === 'ERR_BLOCKED_PRIVATE_IP' || /redirect/i.test(`${error?.message || ''} ${error?.cause?.message || ''}`);
    return { result: miss(), ttl: definitive ? 21600 : 300 };
  }
}
async function resolveTxt(name) {
  const resolver = new Resolver({ timeout: 3000, tries: 1 });
  let timer;
  try {
    return await Promise.race([resolver.resolveTxt(name), new Promise((_, reject) => { timer = setTimeout(() => { resolver.cancel(); reject(new Error('DNS timeout')); }, 3000); })]);
  } finally { clearTimeout(timer); }
}
export async function warmBimiLogo(domain, { cache = kv, resolve = resolveTxt, fetchImpl = safeFetch, sanitize = sanitizeBimiSvg } = {}) {
  const normalized = normalizeSenderDomain(domain);
  if (!normalized) return miss();
  if (inflight.has(normalized)) return inflight.get(normalized);
  if (inflight.size >= 102) return miss();
  const promise = limit('bimi', async () => {
    const value = await cache.get(keyFor(normalized));
    // A live slot can contain a format this version cannot understand. Leave it
    // untouched; NX also protects a future writer racing the lookup below.
    if (value != null) return await parseCache(value) || miss();
    const { result, ttl } = await lookup(normalized, { resolve, fetchImpl, sanitize });
    await cache.set(keyFor(normalized), JSON.stringify(result.kind === 'image' ? { v: 1, kind: 'image', pngBase64: result.bytes.toString('base64') } : { v: 1, kind: 'miss' }), { EX: ttl, NX: true });
    return result;
  }).finally(() => inflight.delete(normalized));
  inflight.set(normalized, promise);
  return promise;
}
export async function noteBimi(account, messageId, parsed, { warm = warmBimiLogo } = {}) {
  const domain = domainOf(parsed?.fromEmail);
  const trust = normalizeAuthservId(account?.trusted_authserv_id);
  if (!domain || !trust || !dmarcPassFor(parsed?.parsedHeaders, trust, domain)) return;
  const updated = await query('UPDATE messages SET bimi_domain = $1, bimi_authserv_id = $2 WHERE id = $3 AND account_id = $4 RETURNING id', [domain, trust, messageId, account.id]);
  if (!updated.rowCount) return;
  const prefs = await query('SELECT preferences FROM users WHERE id = $1', [account.user_id]);
  if (prefs.rows[0]?.preferences?.senderFavicons === true) await warm(domain);
}
