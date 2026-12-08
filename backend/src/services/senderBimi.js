import crypto from 'node:crypto';
import { Resolver } from 'node:dns/promises';
import { kv } from './kvStore.js';
import { normalizeSenderDomain, readBodyLimited, parseCached, serialize } from './senderFavicon.js';
import { safeFetch } from './safeFetch.js';
import { sanitizeBimiSvg } from './bimiSvg.js';
import { dmarcPassFor, normalizeAuthservId } from './spamParser.js';

const keyFor = domain => `sender-bimi:v1:${crypto.createHash('sha256').update(domain).digest('hex')}`;
const miss = () => ({ kind: 'miss' });
export function domainOf(email) {
  if (typeof email !== 'string') return null;
  const parts = email.trim().split('@');
  return parts.length === 2 && parts[0] ? normalizeSenderDomain(parts[1]) : null;
}
export async function readCachedBimiLogo(domain, { cache = kv } = {}) {
  const normalized = normalizeSenderDomain(domain);
  if (!normalized) return miss();
  try { return parseCached(await cache.get(keyFor(normalized)), 128); } catch { return miss(); }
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
  if (!normalized || await cache.get(keyFor(normalized)) != null) return false;
  const { result, ttl } = await lookup(normalized, { resolve, fetchImpl, sanitize });
  if (result.kind === 'miss') result.reason = ttl === 300 ? 'transient' : 'not-found';
  const written = await cache.set(keyFor(normalized), serialize(result), { EX: ttl, NX: true });
  return written === 'OK' && result.kind === 'image';
}
export function bimiProvenance(account, parsed) {
  const domain = domainOf(parsed?.fromEmail);
  const trust = normalizeAuthservId(account?.trusted_authserv_id);
  return domain && trust && dmarcPassFor(parsed?.parsedHeaders, trust, domain) ? [domain, trust] : [null, null];
}
export function provenanceHolds(row) {
  const trust = normalizeAuthservId(row?.trusted_authserv_id);
  return Boolean(trust && trust === normalizeAuthservId(row?.bimi_authserv_id));
}
