import { createHash } from 'node:crypto';
import { query } from './db.js';
import { kv } from './kvStore.js';
import { normalizeAuthservId, trustedBimiResult } from './spamParser.js';
import { sanitizeBimiSvg } from './bimiSvg.js';

const hash = value => createHash('sha256').update(value).digest('hex');
export const bimiScope = (id, email) => {
  const trusted = normalizeAuthservId(id);
  if (!trusted || typeof email !== 'string' || !email.trim()) return null;
  return hash(`${trusted}\n${email.trim().toLowerCase()}`).slice(0, 16);
};
export const bimiKey = (accountId, svgHash) => `bimi-logo:v1:${accountId}:${svgHash}`;

export async function storeBimiLogo(account, messageId, parsed) {
  try {
    const headers = parsed.parsedHeaders;
    const indicator = headers?.['bimi-indicator'];
    if (typeof indicator !== 'string' || !indicator || /[\r\n]/.test(indicator)) return;
    const { rows } = await query('SELECT enabled, bimi_logos, trusted_authserv_id FROM email_accounts WHERE id = $1', [account.id]);
    const current = rows[0];
    const email = parsed.fromEmail;
    if (!current?.enabled || !current.bimi_logos || !current.trusted_authserv_id || typeof email !== 'string') return;
    const domain = email.trim().split('@');
    if (domain.length !== 2 || !domain[0] || !domain[1] || !trustedBimiResult(headers, current.trusted_authserv_id, domain[1])) return;
    const encoded = indicator.replace(/[ \t]/g, '');
    if (encoded.length > Math.ceil(32768 / 3) * 4) return;
    const svg = Buffer.from(encoded, 'base64');
    if (!svg.length || svg.toString('base64') !== encoded) return;
    const svgHash = hash(svg).slice(0, 32);
    const key = bimiKey(account.id, svgHash);
    if (!(await kv.pExpire(key, 30 * 24 * 60 * 60 * 1000))) {
      const bytes = await sanitizeBimiSvg(svg);
      if (!bytes) return;
      await kv.set(key, bytes.toString('base64'), { EX: 30 * 24 * 60 * 60 });
    }
    await query('UPDATE messages SET bimi_logo = $1 WHERE id = $2 AND account_id = $3', [`${svgHash}.${bimiScope(current.trusted_authserv_id, email)}`, messageId, account.id]);
  } catch (err) {
    console.warn('BIMI logo storage failed:', err.message);
  }
}
