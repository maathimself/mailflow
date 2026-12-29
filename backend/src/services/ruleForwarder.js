import { createHmac } from 'crypto';
import { embedInlineDataImages } from '../utils/inlineImages.js';
import { query } from './db.js';
import { deriveKey } from './encryption.js';
import { sanitizeEmail, withoutDarkScheme } from './emailSanitizer.js';
import { createAccountSmtpTransport } from './smtpTransport.js';
import { mailerHeader } from './mailerIdentity.js';

const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const LOOP_HEADER = 'X-MailFlow-Loop';
// The most tokens a forward carries: its own and the newest nine it received.
const MAX_LOOP_TOKENS = 10;

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function parseAddresses(value) {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return [];

  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function formatAddress(address) {
  if (typeof address === 'string') return address;
  if (!address || typeof address !== 'object') return '';

  const email = address.address || address.email || '';
  return address.name ? `${address.name} <${email}>` : email;
}

function formatAddresses(value) {
  return parseAddresses(value).map(formatAddress).filter(Boolean).join(', ');
}

function formatUtcDate(value) {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toUTCString();
}

function forwardSubject(value) {
  const subject = String(value ?? '');
  return /^Fwd:/i.test(subject) ? subject : `Fwd: ${subject}`;
}

function htmlToPlainText(value) {
  const namedEntities = new Map([
    ['amp', '&'],
    ['apos', "'"],
    ['gt', '>'],
    ['lt', '<'],
    ['nbsp', ' '],
    ['quot', '"'],
  ]);
  return String(value ?? '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:blockquote|div|h[1-6]|li|p|pre|tr)\s*>/gi, '\n')
    .replace(/<li(?:\s[^>]*)?>/gi, '- ')
    .replace(/<[^>]*>/g, '')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const codePoint = Number.parseInt(hex, 16);
      return codePoint <= 0x10FFFF ? String.fromCodePoint(codePoint) : ' ';
    })
    .replace(/&#([0-9]+);/g, (_, decimal) => {
      const codePoint = Number.parseInt(decimal, 10);
      return codePoint <= 0x10FFFF ? String.fromCodePoint(codePoint) : ' ';
    })
    .replace(/&([a-z]+);/gi, (_, name) =>
      namedEntities.get(name.toLowerCase()) ?? ' ')
    .replace(/[^\S\r\n]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function parseAttachments(value) {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return [];

  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function forwardedHeaders(row) {
  const from = formatAddress({
    name: row.from_name,
    address: row.from_email,
  });
  return [
    ['From', from],
    ['Date', formatUtcDate(row.date)],
    ['Subject', row.subject || ''],
    ['To', formatAddresses(row.to_addresses)],
    ['Cc', formatAddresses(row.cc_addresses)],
  ].filter(([, value]) => value);
}

// A forward is a new message, so when a copy lands back in a mailbox that forwards it (two
// rules forwarding to each other, or one forwarding to its own alias) nothing ties it to the
// mail it came from, and it would go round forever. Each forward carries the tokens of the
// message it was made from plus its own mailbox's, so a mailbox that finds its own token has
// already forwarded this mail. The token is per mailbox, not per rule or recipient, so a copy
// that comes back cannot fan out through the mailbox's other forward rules. It is an HMAC of
// the address under a key derived from ENCRYPTION_KEY: a sender knows the address but not the
// key, so cannot work out a mailbox's token to stop its rules forwarding their mail, and the
// header does not list the addresses on the way. Only this instance recomputes its own tokens;
// other instances' tokens are passed on as they are.
function loopToken(account) {
  const key = deriveKey('rule-forward-loop');
  if (!key) throw new Error('ENCRYPTION_KEY is not set or invalid — cannot make the forward loop token');
  return createHmac('sha256', key)
    .update((account.email_address || '').trim().toLowerCase())
    .digest('hex')
    .slice(0, 16);
}

// Only well-formed tokens are passed on: the header may have come from the sender.
function receivedLoopTokens(message) {
  const value = message.parsedHeaders?.[LOOP_HEADER.toLowerCase()];
  return typeof value === 'string' ? value.match(/\b[0-9a-f]{16}\b/g) || [] : [];
}

export function buildForwardMessage({
  row,
  account,
  recipient,
  text,
  html,
  attachments = [],
  loopTokens = [],
}) {
  const headers = forwardedHeaders(row);
  const forwardHeaderText = [
    '---------- Forwarded message ----------',
    ...headers.map(([label, value]) => `${label}: ${value}`),
  ].join('\n');
  const forwardHeaderHtml = [
    '<div>---------- Forwarded message ----------<br>',
    ...headers.map(([label, value]) =>
      `<strong>${escapeHtml(label)}:</strong> ${escapeHtml(value)}<br>`),
    '</div><br>',
  ].join('');
  const safeHtml = forwardableHtml(html);
  const plainBody = text || htmlToPlainText(safeHtml);

  return {
    from: `${account.sender_name || account.name} <${account.email_address}>`,
    to: recipient,
    // Same as composed mail: no X-Mailer unless SMTP_X_MAILER asks for one (#877).
    xMailer: mailerHeader(),
    // The newest nine received tokens and this mailbox's: the header stays short, and tokens a
    // sender adds are pushed out instead of stopping the forward. A loop through up to ten
    // mailboxes is still caught; one through more is not.
    headers: {
      [LOOP_HEADER]: [...loopTokens.slice(-(MAX_LOOP_TOKENS - 1)), loopToken(account)].join(', '),
    },
    subject: forwardSubject(row.subject),
    text: `${forwardHeaderText}\n\n${plainBody}`,
    ...(safeHtml ? { html: `${forwardHeaderHtml}${safeHtml}` } : {}),
    ...(attachments.length ? { attachments } : {}),
  };
}

function ensureAttachmentLimit(attachments) {
  const totalBytes = attachments.reduce(
    (sum, attachment) => sum + (attachment.content?.length || 0),
    0
  );
  if (totalBytes > MAX_ATTACHMENT_BYTES) {
    throw new Error('Total attachment size exceeds 25 MB');
  }
}

// The email as it leaves MailFlow. `html` is either raw from the server or the stored body, which is
// already sanitized and ends with the sender's dark CSS switched off (media="not all"). Sanitizing
// that again drops the switch, since <style> keeps no attributes, and the dark rules would go out
// active; so a stored dark block is taken off first, and the one sanitizing makes is taken off after.
function forwardableHtml(html) {
  return html ? withoutDarkScheme(sanitizeEmail(withoutDarkScheme(html))) : html;
}

async function loadForwardContent({ row, account, imapManager }) {
  let text = row.body_text;
  let html = row.body_html;
  let fetchedParts = [];
  let inlineParts = [];
  if (!text && !html) {
    const fetched = await imapManager.fetchMessageBody(
      account,
      row.uid,
      row.folder
    );
    text = fetched.text;
    html = fetched.html;
    fetchedParts = parseAttachments(fetched.attachments);
    inlineParts = fetched.inlineParts || [];
  }

  // An image the HTML shows as a data: URI goes out inline (embedInlineDataImages below), so it is
  // not attached again: one the stored list still names from sync time, before the body showed it
  // was part of the page, and an attached file the HTML also shows, marked shownInline (#640).
  const shownInline = new Set(html ? inlineParts.map(String) : []);
  const storedParts = [];
  const seenParts = new Set();
  for (const attachment of [
    ...parseAttachments(row.attachments),
    ...fetchedParts,
  ]) {
    if (
      !attachment ||
      typeof attachment !== 'object' ||
      attachment.part === undefined ||
      attachment.part === null
    ) {
      continue;
    }
    const partKey = String(attachment.part);
    if (shownInline.has(partKey) || (html && attachment.shownInline)) continue;
    if (seenParts.has(partKey)) continue;
    seenParts.add(partKey);
    storedParts.push(attachment);
  }
  const knownBytes = storedParts.reduce(
    (sum, attachment) =>
      sum + (Number.isFinite(Number(attachment.size))
        ? Number(attachment.size)
        : 0),
    0
  );
  if (knownBytes > MAX_ATTACHMENT_BYTES) {
    throw new Error('Total attachment size exceeds 25 MB');
  }

  let fetchedAttachments = [];
  if (storedParts.length) {
    const buffers = await imapManager.fetchMultipleAttachments(
      account,
      row.uid,
      row.folder,
      storedParts
    );
    fetchedAttachments = storedParts.map(attachment => {
      const content = buffers.get(attachment.part);
      if (!content) {
        throw new Error('Forward attachment unavailable');
      }
      return {
        filename: attachment.filename || 'attachment',
        content,
        contentType: attachment.type || 'application/octet-stream',
      };
    });
  }

  const safeHtml = forwardableHtml(html);
  const embedded = embedInlineDataImages(safeHtml);
  const attachments = [
    ...embedded.attachments,
    ...fetchedAttachments,
  ];
  ensureAttachmentLimit(attachments);

  return {
    text,
    html: embedded.html,
    attachments,
  };
}

// The id of this rule's forward of the same message stored under another row: same account,
// Message-ID and sender, and the same date (within a second) or subject. Some senders reuse a
// Message-ID, so the sender and one more field must agree. The date is the server's arrival date,
// which a mailbox migration often resets, so the subject also counts. Used inside a query that
// defines src (rfc, date, sender, subject) and binds $1 rule id, $2 message row id, $3 account id.
const SAME_MESSAGE_FORWARD = `
  SELECT p.id FROM inbox_rule_forwards p, src
   WHERE src.rfc IS NOT NULL
     AND p.rule_id = $1 AND p.account_id = $3 AND p.rfc_message_id = src.rfc AND p.message_id <> $2
     AND p.message_from IS NOT DISTINCT FROM src.sender
     AND (abs(extract(epoch FROM (p.message_date - src.date))) <= 1
          OR p.message_subject IS NOT DISTINCT FROM src.subject)`;

export async function forwardRuleMessage({
  ruleId,
  message,
  account,
  imapManager,
  recipient,
}) {
  const loopTokens = receivedLoopTokens(message);
  if (loopTokens.includes(loopToken(account))) {
    console.warn(
      `ruleForwarder: rule ${ruleId} did not forward message ${message.id}: forwarding loop detected`
    );
    return 'loop';
  }

  // A message stored again under a new row id (the server renumbered the folder, or a setup backup
  // was restored) is still the message this rule already forwarded (#940). The reservation keeps
  // the message's own identity (SAME_MESSAGE_FORWARD), and none is made while this rule holds one
  // for the same message under another row. Without a Message-ID only the row id counts.
  const reserved = await query(
    `WITH src AS (
       SELECT message_id AS rfc, date, lower(from_email) AS sender, subject FROM messages WHERE id = $2 AND account_id = $3
     )
     INSERT INTO inbox_rule_forwards (rule_id, message_id, account_id, rfc_message_id, message_date, message_from, message_subject)
     SELECT $1, $2, $3, src.rfc, src.date, src.sender, src.subject FROM (SELECT 1) one LEFT JOIN src ON true
     WHERE NOT EXISTS (${SAME_MESSAGE_FORWARD})
     ON CONFLICT (rule_id, message_id) DO NOTHING
     RETURNING id`,
    [ruleId, message.id, account.id]
  );
  if (!reserved.rows.length) {
    const existing = await query(
      `WITH src AS (
         SELECT message_id AS rfc, date, lower(from_email) AS sender, subject FROM messages WHERE id = $2 AND account_id = $3
       )
       SELECT status
       FROM inbox_rule_forwards f
       WHERE f.rule_id = $1 AND (f.message_id = $2 OR f.id IN (${SAME_MESSAGE_FORWARD}))
       ORDER BY (status = 'sent') DESC
       LIMIT 1`,
      [ruleId, message.id, account.id]
    );
    if (existing.rows[0]?.status === 'sent') return 'duplicate';
    throw new Error('Forward delivery pending');
  }

  const reservationId = reserved.rows[0].id;
  let delivered = false;
  try {
    const rowResult = await query(
      `SELECT id, account_id, uid, folder, subject, from_name, from_email,
              to_addresses, cc_addresses, date, body_text, body_html, attachments
       FROM messages
       WHERE id = $1 AND account_id = $2`,
      [message.id, account.id]
    );
    if (!rowResult.rows.length) {
      throw new Error('Forward source message not found');
    }
    const row = rowResult.rows[0];

    const content = await loadForwardContent({ row, account, imapManager });
    const mailOptions = buildForwardMessage({
      row,
      account,
      recipient,
      loopTokens,
      ...content,
    });

    const smtp = await createAccountSmtpTransport(account);
    if (smtp.error) throw new Error(smtp.error);
    if (!smtp.transport) throw new Error('SMTP transport is unavailable');

    try {
      await smtp.transport.sendMail(mailOptions);
    } catch {
      throw new Error('Forward delivery failed');
    }
    delivered = true;
    await query(
      `UPDATE inbox_rule_forwards
       SET status = 'sent', sent_at = NOW()
       WHERE id = $1`,
      [reservationId]
    );
    return 'sent';
  } catch (err) {
    if (!delivered) {
      await query(
        `DELETE FROM inbox_rule_forwards
         WHERE id = $1 AND status = 'pending'`,
        [reservationId]
      ).catch(() => {});
    }
    throw err;
  }
}
