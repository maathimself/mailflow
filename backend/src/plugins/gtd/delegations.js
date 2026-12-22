// Who a thread was delegated to. One plugin_data record per account and thread, keyed
// `delegation:<accountId>:<threadKey>` and owned by the user, holding { version, contact, delegatedAt }.
// The Delegated label itself stays a message copy in the Delegated folder; a record outlives that
// copy only until afterLabelRemove, messageRowsDeleted or the tick sweep notices it is gone.
import { storage, logger, UUID_RE, folderCacheMatchesServer, getThreadKeysInFolders, getThreadKeysForMessageIdHeaders, getMessagesByThreadKeys } from '../api.js';

// plugin_data.key is VARCHAR(255); a thread key can be longer.
const MAX_KEY_LENGTH = 255;
export const DELEGATION_VERSION = 1;
export const readableDelegation = value => value && value.version === DELEGATION_VERSION;

export const delegationPrefix = accountId => `delegation:${accountId}:`;
export const delegationKey = (accountId, threadKey) => `${delegationPrefix(accountId)}${threadKey}`;
export const delegationKeyFits = (accountId, threadKey) => delegationKey(accountId, threadKey).length <= MAX_KEY_LENGTH;

// A contact snapshot from the client: null, or { id, name, email } with a name or an email.
// Returns the trimmed contact, null, or undefined when the shape is wrong.
export function parseContact(value) {
  if (value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  if (typeof value.id !== 'string' || !UUID_RE.test(value.id)) return undefined;
  const text = (field, max) => {
    const raw = value[field];
    if (raw == null) return null;
    if (typeof raw !== 'string') return undefined;
    const trimmed = raw.trim();
    if (trimmed.length > max) return undefined;
    return trimmed || null;
  };
  const name = text('name', 255);
  const email = text('email', 320);
  if (name === undefined || email === undefined || (!name && !email)) return undefined;
  return { id: value.id, name, email };
}

// Delete the record of each thread with no live row left in `folder` (the Delegated folder).
export async function clearUndelegated(account, folder, threadKeys) {
  const keys = [...new Set((threadKeys || []).filter(Boolean))];
  if (!keys.length) return;
  const rows = await getMessagesByThreadKeys(account.id, keys);
  const live = new Set(rows.filter(row => row.folder === folder).map(row => row.thread_key));
  const candidates = keys.filter(threadKey => !live.has(threadKey));
  const records = new Map((await storage.getValues('gtd', candidates.map(threadKey => delegationKey(account.id, threadKey))))
    .map(row => [row.key, row.value]));
  for (const threadKey of candidates) {
    const value = records.get(delegationKey(account.id, threadKey));
    if (!readableDelegation(value) || !Number.isFinite(Date.parse(value.delegatedAt))) continue;
    try {
      // A re-delegation between read and delete can lose one contact; re-delegating restores it.
      // Closing this window needs a conditional delete beyond the three storage functions agreed in #342.
      await storage.del('gtd', delegationKey(account.id, threadKey));
    } catch (err) {
      console.warn(`GTD delegation clear failed for ${account.id}:`, err.message);
    }
  }
}

// Tick backstop for removals the hooks missed. Runs only when the Delegated folder's cache holds
// as many rows as the server reports, since a cache still refilling after a purge would make every
// older delegation look orphaned. A record whose thread key sync rewrote (the root arrived, or a
// heal) follows the thread to its new key instead of being deleted. A record written since this
// sync started stays: without UIDPLUS its copy reaches the cache only on a later sync.
// A rewritten key is followed only while a live row still carries the old key as its Message-ID; if that row was removed first the contact is lost and re-delegating restores it.
export async function sweepDelegations(account, folder, syncStartedAt) {
  if (!(await folderCacheMatchesServer(account.id, folder))) {
    logger.debug(`GTD delegation sweep skipped for ${account.id}: ${folder} cache does not match the server`);
    return;
  }
  const prefix = delegationPrefix(account.id);
  const keys = await storage.listKeys('gtd', prefix, account.user_id);
  if (!keys.length) return;
  const live = new Set(await getThreadKeysInFolders(account.id, [folder]));
  const orphans = keys.map(key => key.slice(prefix.length)).filter(threadKey => !live.has(threadKey));
  if (!orphans.length) return;

  // A thread key is its root's Message-ID, so the row carrying an orphan key as its own
  // Message-ID names the thread it belongs to now.
  const renames = new Map();
  const current = (await getThreadKeysForMessageIdHeaders(account.id, orphans)).filter(key => live.has(key));
  if (current.length) {
    const orphanSet = new Set(orphans);
    for (const row of await getMessagesByThreadKeys(account.id, current)) {
      if (!orphanSet.has(row.message_id) || renames.has(row.message_id) || !live.has(row.thread_key)) continue;
      if (delegationKeyFits(account.id, row.thread_key)) renames.set(row.message_id, row.thread_key);
    }
  }

  const orphanKeys = orphans.map(threadKey => delegationKey(account.id, threadKey));
  const newKeys = [...new Set(renames.values())].map(threadKey => delegationKey(account.id, threadKey));
  const records = new Map((await storage.getValues('gtd', [...orphanKeys, ...newKeys])).map(row => [row.key, row]));

  let moved = 0;
  let deleted = 0;
  for (const threadKey of orphans) {
    const key = delegationKey(account.id, threadKey);
    try {
      const record = records.get(key);
      if (!record) continue;
      if (!readableDelegation(record.value)) continue;
      const delegatedAt = Date.parse(record.value.delegatedAt);
      if (!Number.isFinite(delegatedAt) || delegatedAt >= syncStartedAt) continue;
      const renamed = renames.get(threadKey);
      const newKey = renamed && delegationKey(account.id, renamed);
      if (newKey && !records.has(newKey)) {
        await storage.put('gtd', newKey, { value: record.value, ownerId: account.user_id });
        records.set(newKey, record);
        moved++;
      } else {
        deleted++;
      }
      // A re-delegation between the read and this delete can be lost; re-delegating restores the person.
      await storage.del('gtd', key);
    } catch (err) {
      console.warn(`GTD delegation sweep failed for ${account.id}:`, err.message);
    }
  }
  if (moved || deleted) logger.info(`GTD delegation sweep for ${account.id}: moved ${moved}, deleted ${deleted}`);
}
