import { query } from '../services/db.js';

// Generic per-plugin storage — lets a plugin own data without raw DB access.
//
// A record is keyed by (pluginId, key) and holds a JSON `value`, an optional binary `blob`
// (+ mime), an optional `ownerId` (a user; the row is cascade-deleted when they're deleted),
// and a `visibility` flag the plugin can use for its own read gating. Modeled on the existing
// user_integrations table, extended to carry blobs. See migration 0041_plugin_data.sql.
//
// This is the first safe, generic capability of the plugin platform: the GTD inbox-zero pet
// is its first consumer, and it's the storage surface future (sandboxed) plugins will use.

export async function put(pluginId, key, { value = {}, blob = null, mime = null, ownerId = null, visibility = 'private' } = {}) {
  await query(
    `INSERT INTO plugin_data (plugin_id, key, owner_id, value, blob, blob_mime, visibility, updated_at)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, NOW())
     ON CONFLICT (plugin_id, key) DO UPDATE SET
       owner_id   = EXCLUDED.owner_id,
       value      = EXCLUDED.value,
       blob       = EXCLUDED.blob,
       blob_mime  = EXCLUDED.blob_mime,
       visibility = EXCLUDED.visibility,
       updated_at = NOW()`,
    [pluginId, key, ownerId, JSON.stringify(value), blob, mime, visibility]
  );
}

// Metadata (no blob) — key, owner, JSON value, visibility. Null when absent.
export async function getValue(pluginId, key) {
  const { rows } = await query(
    `SELECT key, owner_id, value, visibility FROM plugin_data WHERE plugin_id = $1 AND key = $2`,
    [pluginId, key]
  );
  return rows[0] || null;
}

// Owner-scoped enumeration, without loading binary attachments.
export async function listValues(pluginId, ownerId) {
  if (!ownerId) throw new Error('An owner is required to list plugin data');
  const { rows } = await query(
    `SELECT key, owner_id, value, visibility FROM plugin_data
     WHERE plugin_id = $1 AND owner_id = $2 ORDER BY updated_at DESC, key`,
    [pluginId, ownerId]
  );
  return rows;
}

// The binary blob + mime (and owner/visibility for gating). Null when absent.
export async function getBlob(pluginId, key) {
  const { rows } = await query(
    `SELECT blob, blob_mime, owner_id, visibility FROM plugin_data WHERE plugin_id = $1 AND key = $2`,
    [pluginId, key]
  );
  return rows[0] || null;
}

export async function del(pluginId, key) {
  await query(`DELETE FROM plugin_data WHERE plugin_id = $1 AND key = $2`, [pluginId, key]);
}

// Many records in one statement. Rows for absent keys are simply missing.
export async function getValues(pluginId, keys) {
  if (!keys?.length) return [];
  const { rows } = await query(
    `SELECT key, owner_id, value, visibility FROM plugin_data WHERE plugin_id = $1 AND key = ANY($2::text[])`,
    [pluginId, keys]
  );
  return rows;
}

// Prefix reads and deletes must name one account (`<kind>:<accountId>:`), so a bug cannot list or
// sweep every user's records with '' or a bare kind.
const ACCOUNT_PREFIX_RE = /^[^:]+:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:/i;
function assertAccountPrefix(prefix) {
  if (typeof prefix !== 'string' || !ACCOUNT_PREFIX_RE.test(prefix)) {
    throw new Error('A storage prefix must name an account: <kind>:<accountId>:');
  }
}

// starts_with, not LIKE: keys can contain '_' and '%'.
export async function listKeys(pluginId, prefix, ownerId) {
  assertAccountPrefix(prefix);
  if (!ownerId) throw new Error('An owner is required to list plugin data');
  const { rows } = await query(
    `SELECT key FROM plugin_data WHERE plugin_id = $1 AND owner_id = $2 AND starts_with(key, $3)`,
    [pluginId, ownerId, prefix]
  );
  return rows.map(r => r.key);
}

export async function deleteByPrefix(pluginId, prefix) {
  assertAccountPrefix(prefix);
  const { rowCount } = await query(
    `DELETE FROM plugin_data WHERE plugin_id = $1 AND starts_with(key, $2)`,
    [pluginId, prefix]
  );
  return rowCount;
}
