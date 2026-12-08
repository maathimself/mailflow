import { query } from './db.js';
import { encryptBytes, decryptBytes } from './encryption.js';

// The composer that was open when the screen locked (GHSA-9gm3-4jrr-28mw). The browser hands its
// state here and drops it from memory, so a page tricked into leaving the lock screen (a forged
// unlock answer) has nothing to show: the state comes back only through GET, which the screen
// lock gate refuses until the PIN is verified. Writing is allowed while locked; reading is not.
//
// Kept per session in kv_store, encrypted under its own derived key and bound to the session,
// user and token. A few slots per session (one per open tab); the oldest is dropped past that.

export const STASH_TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/;
export const STASH_MAX_PER_SESSION = 5;
export const STASH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const PURPOSE = 'lock-compose-stash';
const prefix = sessionId => `lockstash:${sessionId}:`;
const aad = (sessionId, userId, token) => `${sessionId}:${userId}:${token}`;

export async function putStash({ sessionId, userId, token, data }) {
  const sealed = encryptBytes(Buffer.from(JSON.stringify(data ?? null), 'utf8'), { purpose: PURPOSE, aad: aad(sessionId, userId, token) });
  await query(
    `INSERT INTO kv_store (key, value, expires_at) VALUES ($1, $2, now() + $3::bigint * interval '1 millisecond')
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, expires_at = EXCLUDED.expires_at`,
    [prefix(sessionId) + token, sealed.toString('base64'), STASH_TTL_MS],
  );
  // Past the cap, the slots written longest ago go (expiry is write time + TTL, so it orders them).
  await query(
    `DELETE FROM kv_store WHERE key IN (
       SELECT key FROM kv_store WHERE key LIKE $1 ORDER BY expires_at DESC OFFSET $2)`,
    [likePrefix(sessionId), STASH_MAX_PER_SESSION],
  );
}

// Resolves { found, data } and removes the slot once read.
export async function takeStash({ sessionId, userId, token }) {
  const { rows } = await query(
    `DELETE FROM kv_store WHERE key = $1 AND (expires_at IS NULL OR expires_at > now()) RETURNING value`,
    [prefix(sessionId) + token],
  );
  if (!rows.length) return { found: false };
  const plain = decryptBytes(Buffer.from(rows[0].value, 'base64'), { purpose: PURPOSE, aad: aad(sessionId, userId, token) });
  if (!plain) return { found: false };
  return { found: true, data: JSON.parse(plain.toString('utf8')) };
}

export async function clearSessionStashes(sessionId) {
  if (!sessionId) return;
  await query('DELETE FROM kv_store WHERE key LIKE $1', [likePrefix(sessionId)]);
}

// Session ids are base64url-ish; escape LIKE wildcards anyway.
function likePrefix(sessionId) {
  return prefix(sessionId).replace(/[\\%_]/g, c => `\\${c}`) + '%';
}
