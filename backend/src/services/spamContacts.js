import { query } from './db.js';
import { normalizeContactAddress } from './spamRules.js';

// The contact set FROM_IN_USER_CONTACTS checks (spamRules.js), for one message: its sender's
// normalized address when the sender is someone the user writes to or saved, otherwise empty.
// Both callers passed an empty set, so the rule could never fire and a reply from a regular
// correspondent got no credit for it (#941).
//
// Only real contacts count. Senders MailFlow saves on its own (is_auto) are in the same table,
// and counting them would exempt any spammer who has mailed the user before. Sending to an
// address makes it a real contact (outgoingMail.js learnRecipients clears is_auto).
//
// The lookup matches the address as stored, lower-cased; the set holds the normalized form the
// rule compares against (no +tag, no Gmail dots). A failed lookup leaves the set empty, as it
// always was.
export async function senderContacts(userId, fromEmail) {
  const address = typeof fromEmail === 'string' ? fromEmail.trim().toLowerCase() : '';
  if (!userId || !address || !address.includes('@')) return new Set();
  try {
    const { rows } = await query(
      `SELECT 1 FROM contacts c
        WHERE c.user_id = $1 AND (c.is_auto = false OR c.send_count > 0)
          AND (lower(c.primary_email) = $2
               OR (jsonb_typeof(c.emails) = 'array' AND EXISTS (
                     SELECT 1 FROM jsonb_array_elements(c.emails) e WHERE lower(e->>'value') = $3)))
        LIMIT 1`,
      [userId, address, address],
    );
    const normalized = normalizeContactAddress(address);
    return rows.length && normalized ? new Set([normalized]) : new Set();
  } catch (err) {
    console.warn('spamContacts: contact lookup failed:', err.message);
    return new Set();
  }
}
