import { query } from './db.js';

// Which of the messages a push notification announced are still new (#865): unread, not deleted,
// and still in the folder they arrived in, so one read, archived, moved or deleted since, here or
// on another device, is not. The service worker asks when the app opens or its unread count moves,
// and closes a notification whose messages are all done, or rewrites it to the ones left.

export const MAX_RECONCILE_MESSAGES = 100;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The pairs worth asking about: well-formed, at most MAX_RECONCILE_MESSAGES, each id once.
export function reconcileRequest(messages) {
  const seen = new Set();
  const ids = [];
  const folders = [];
  for (const m of Array.isArray(messages) ? messages : []) {
    if (ids.length >= MAX_RECONCILE_MESSAGES) break;
    if (!m || typeof m.id !== 'string' || !UUID_RE.test(m.id) || seen.has(m.id)) continue;
    if (typeof m.folder !== 'string' || !m.folder || m.folder.length > 1000) continue;
    seen.add(m.id);
    ids.push(m.id);
    folders.push(m.folder);
  }
  return { ids, folders };
}

// The home screen badge's number: unread in the inboxes of enabled accounts.
export async function inboxUnreadTotal(userId) {
  const r = await query(
    `SELECT COUNT(*)::int AS total FROM messages m
     JOIN email_accounts a ON a.id = m.account_id
     WHERE a.user_id = $1 AND a.enabled = true AND m.folder = 'INBOX' AND m.is_read = false AND m.is_deleted = false`,
    [userId]
  );
  return r.rows[0]?.total ?? 0;
}

// Still-new messages among `messages` ([{ id, folder }]), in the order asked, with what a
// notification shows of them. Another user's message never matches.
export async function stillNewMessages(userId, messages) {
  const { ids, folders } = reconcileRequest(messages);
  if (!ids.length) return [];
  const r = await query(
    `SELECT m.id, m.from_name, m.from_email, m.subject
       FROM unnest($2::uuid[], $3::text[]) AS p(id, folder)
       JOIN messages m ON m.id = p.id AND m.folder = p.folder
       JOIN email_accounts a ON a.id = m.account_id
      WHERE a.user_id = $1 AND m.is_read = false AND m.is_deleted = false`,
    [userId, ids, folders]
  );
  const byId = new Map(r.rows.map(row => [row.id, row]));
  return ids.filter(id => byId.has(id)).map(id => {
    const row = byId.get(id);
    return { id, fromName: row.from_name || '', fromEmail: row.from_email || '', subject: row.subject || '' };
  });
}
