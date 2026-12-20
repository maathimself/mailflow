import { notifyMessageRowsDeleted } from '../services/messageRowsDeleted.js';
import nodemailer from 'nodemailer';
import { randomBytes } from 'crypto';
import { Router } from 'express';
import { query } from '../services/db.js';
import { findOwnedAccount } from '../services/ownership.js';
import { requireAuth } from '../middleware/auth.js';
import { sanitizeSignature, sanitizeComposeBody, sanitizeEmail, composeHtmlToText, proxyRemoteImages } from '../services/emailSanitizer.js';
import { imageProxyPath } from '../services/imageProxy.js';
import { storeFetchedBody } from '../services/messageBodyStore.js';
import { embedInlineDataImages } from '../utils/inlineImages.js';
import { imapManager } from '../index.js';
import { noteDraftsChanged, resolveDraftsFolder, isDraftsPath, findReplacedDraft } from '../services/draftCopies.js';
import { draftFolderPaths, createReplyGraph, replyChainIdsFor, indexReplyDrafts, indexDirectReplyDrafts, createReplyDraftIndex, headerIds } from '../services/replyDraftLookup.js';
import { splitNameAngleAddr } from '../services/messageParser.js';

// deleteSentDraft lived here before it moved to services/draftCopies.js.
export { deleteSentDraft } from '../services/draftCopies.js';

const router = Router();
router.use(requireAuth);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Draft attachments: base64 payloads kept in the MIME itself (the draft row stores the body only).
// Bounded so a client cannot stuff an unbounded blob into the Drafts folder.
const MAX_DRAFT_ATTACHMENTS = 5;
const MAX_DRAFT_ATTACHMENT_BYTES = 15 * 1024 * 1024;
const BASE64_RE = /^[A-Za-z0-9+/=]+$/;

const hasUnsafeFilenameChars = (name) => name.includes('/') || name.includes('\\')
  || [...name].some((ch) => ch.charCodeAt(0) < 0x20);

function normalizeDraftAttachments(input) {
  if (input == null) return [];
  if (!Array.isArray(input)) throw Object.assign(new Error('attachments must be an array'), { status: 400 });
  if (input.length > MAX_DRAFT_ATTACHMENTS) throw Object.assign(new Error(`attachments: ${MAX_DRAFT_ATTACHMENTS} files max`), { status: 400 });
  let total = 0;
  return input.map((a) => {
    if (!a || typeof a !== 'object' || Array.isArray(a)) throw Object.assign(new Error('Invalid attachment'), { status: 400 });
    const filename = typeof a.filename === 'string' ? a.filename.trim() : '';
    if (!filename || filename.length > 200 || hasUnsafeFilenameChars(filename)) throw Object.assign(new Error('Invalid attachment filename'), { status: 400 });
    const b64 = typeof a.contentBase64 === 'string' ? a.contentBase64.replace(/\s+/g, '') : '';
    if (!b64 || !BASE64_RE.test(b64)) throw Object.assign(new Error('Invalid attachment content'), { status: 400 });
    const content = Buffer.from(b64, 'base64');
    if (!content.length) throw Object.assign(new Error('Invalid attachment content'), { status: 400 });
    total += content.length;
    if (total > MAX_DRAFT_ATTACHMENT_BYTES) throw Object.assign(new Error('Attachments are too large (15 MB max)'), { status: 400 });
    const contentType = typeof a.contentType === 'string' && /^[\w.+-]+\/[\w.+-]+$/.test(a.contentType) ? a.contentType : undefined;
    return { filename, content, ...(contentType ? { contentType } : {}) };
  });
}

const MAX_REPLY_CONVERSATION = 10000;

function groupReplyRows(rows, keys) {
  const groups = new Map();
  for (const row of rows) {
    const key = row.lookup_key || row.thread_key || row.thread_id || (keys.length === 1 ? keys[0] : null);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return groups;
}

async function replyContexts(userId, ids, { accountId, threaded }) {
  const seeds = (await query(`
    SELECT m.id, m.account_id, m.folder, m.message_id, m.in_reply_to,
      m.thread_references, m.thread_id, m.thread_key, m.date, m.uid FROM messages m
    JOIN email_accounts a ON a.id = m.account_id
    WHERE m.id = ANY($1::uuid[]) AND a.user_id = $2 AND a.enabled = true
      AND m.is_deleted = false AND m.folder = 'INBOX'`, [ids, userId])).rows
    .filter(row => ids.includes(row.id) && (!accountId || row.account_id === accountId));
  const keys = [...new Set(seeds.map(row => row.thread_key || row.thread_id).filter(Boolean))];
  const oversized = new Set();
  const memberRows = threaded && keys.length ? (await query(`
    /* row_members */ SELECT member.*, requested.key AS lookup_key
    FROM unnest($2::text[]) AS requested(key)
    CROSS JOIN LATERAL (
      SELECT m.id, m.account_id, m.folder, m.message_id, m.in_reply_to,
        m.thread_references, m.thread_id, m.thread_key, m.date, m.uid FROM messages m
      JOIN email_accounts a ON a.id = m.account_id
      WHERE a.user_id = $1 AND a.enabled = true AND m.is_deleted = false AND m.folder = 'INBOX'
        AND m.thread_key = requested.key
        AND (($3::uuid IS NOT NULL AND m.account_id = $3)
          OR ($3::uuid IS NULL AND COALESCE(a.include_in_unified_inbox, true)))
      LIMIT $4
    ) member`, [userId, keys, accountId || null, MAX_REPLY_CONVERSATION + 1])).rows : seeds;
  const groups = groupReplyRows(memberRows.filter(row => !accountId || row.account_id === accountId), keys);
  for (const [key, rows] of groups) {
    if (rows.length > MAX_REPLY_CONVERSATION) { oversized.add(key); groups.delete(key); }
  }
  const members = [...groups.values()].flat();
  const accountIds = [...new Set(members.map(row => row.account_id))];
  const accounts = new Map(accountIds.length ? (await query(`
    SELECT * FROM email_accounts WHERE id = ANY($1::uuid[]) AND user_id = $2 AND enabled = true`,
  [accountIds, userId])).rows.filter(account => accountIds.includes(account.id)).map(account => [account.id, account]) : []);
  const paths = new Map();
  if (accounts.size) {
    const folders = (await query(`
      SELECT account_id, path, special_use FROM folders WHERE account_id = ANY($1::uuid[])
        AND COALESCE(no_select, false) = false`, [[...accounts.keys()]])).rows;
    for (const [id, account] of accounts) paths.set(id, draftFolderPaths(id, account.folder_mappings, folders));
  }
  return { seeds, members, paths, accounts, keys, groups, oversized };
}

async function replyGraph(context) {
  const accountIds = [...context.accounts.keys()];
  const requested = context.keys.filter(key => !context.oversized.has(key)).map(key => ({ key,
    thread_ids: [...new Set((context.groups.get(key) || []).map(row => row.thread_id).filter(Boolean))] }));
  if (!accountIds.length || !requested.length) return new Map();
  // Apply the cap to each conversation, so a large row cannot crowd out the
  // other rows. LATERAL bounds rows transferred without copying account data.
  const conversation = (await query(`
    SELECT conversation.*, requested.key AS lookup_key
    FROM jsonb_to_recordset($2::jsonb) AS requested(key text, thread_ids text[])
    CROSS JOIN LATERAL (
      SELECT id, account_id, message_id, in_reply_to, thread_references, thread_id, thread_key
      FROM messages WHERE account_id = ANY($1::uuid[]) AND is_deleted = false
        AND (thread_key = requested.key OR thread_id = ANY(requested.thread_ids))
      LIMIT $3
    ) conversation`, [accountIds, JSON.stringify(requested), MAX_REPLY_CONVERSATION + 1])).rows;
  const groups = groupReplyRows(conversation, context.keys);
  for (const [key, rows] of groups) if (rows.length > MAX_REPLY_CONVERSATION) context.oversized.add(key);
  const eligible = row => !context.oversized.has(row.lookup_key || row.thread_key || row.thread_id);
  return createReplyGraph([...conversation, ...context.members, ...context.seeds].filter(eligible));
}

function rowMembers(seed, context, threaded) {
  return threaded ? context.groups?.get(seed.thread_key || seed.thread_id) || [] : [seed];
}

// index: { component } drafts matched across a conversation's reply chain, for conversation rows;
// { direct } drafts by the message they reply to, for a single message (#794).
function rowDraft(seed, context, index, threaded) {
  if (!threaded) return index.direct.get(seed.account_id)?.get(seed.message_id) || null;
  const matches = rowMembers(seed, context, threaded).map(member =>
    index.component.get(member.account_id)?.get(member.message_id)).filter(Boolean);
  return matches.sort((a, b) => (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0)
    || String(a.id).localeCompare(String(b.id)))[0] || null;
}

function replyScope(input) {
  const accountId = input.accountId || null;
  if (accountId && !UUID_RE.test(accountId)) throw Object.assign(new Error('Invalid account ID'), { status: 400 });
  return { accountId, threaded: input.threaded === true || input.threaded === 'true' };
}

const CACHED_DRAFT_PAGE_SIZE = 500;

async function cachedReplyDraftIndex(context) {
  const accountIds = [...context.accounts.keys()];
  const paths = [...new Set([...context.paths.values()].flat())];
  const none = { component: new Map(), direct: new Map() };
  if (!accountIds.length || !paths.length) return none;
  const pageAfter = async after => (await query(`
    /* draft_candidates */ SELECT id, account_id, folder, uid, message_id,
      in_reply_to, thread_references, thread_id, thread_key, date FROM messages
    WHERE account_id = ANY($1::uuid[]) AND folder = ANY($2::text[]) AND is_deleted = false
      AND (in_reply_to IS NOT NULL OR thread_references IS NOT NULL)
      AND ($3::uuid IS NULL OR id > $3::uuid)
    ORDER BY id LIMIT $4`, [accountIds, paths, after, CACHED_DRAFT_PAGE_SIZE])).rows;
  let page = await pageAfter(null);
  if (!page.length) return none;
  const index = createReplyDraftIndex(await replyGraph(context), context.paths);
  while (page.length) {
    index.add(page);
    if (page.length < CACHED_DRAFT_PAGE_SIZE) break;
    page = await pageAfter(page.at(-1).id);
  }
  return { component: index.result(context.members), direct: index.replies(context.members) };
}

router.post('/reply-drafts/indicators', async (req, res) => {
  const { ids } = req.body;
  if (!Array.isArray(ids) || ids.length > 100 || ids.some(id => typeof id !== 'string' || !UUID_RE.test(id))) {
    return res.status(400).json({ error: 'At most 100 message IDs required' });
  }
  try {
    const scope = replyScope(req.body);
    const context = await replyContexts(req.session.userId, [...new Set(ids)], scope);
    if (!context.seeds.length) return res.json({ indicators: {} });
    const index = await cachedReplyDraftIndex(context);
    res.json({ indicators: Object.fromEntries(context.seeds.map(seed => {
      const draft = rowDraft(seed, context, index, scope.threaded);
      return [seed.id, context.oversized.has(seed.thread_key || seed.thread_id) ? { unknown: true }
        : { exists: Boolean(draft), ...(draft ? { accountId: draft.account_id } : {}) }];
    })) });
  } catch (err) {
    console.error('Reply draft indicators failed:', err.message);
    res.status(err.status || 503).json({ error: 'Could not check reply drafts' });
  }
});

router.get('/messages/:id/reply-draft', async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Invalid message ID' });
  try {
    const scope = replyScope(req.query);
    const context = await replyContexts(req.session.userId, [req.params.id], scope);
    const selected = context.seeds[0];
    if (!selected) return res.status(404).json({ error: 'Message not found' });
    const candidates = [];
    const searches = new Map();
    const graph = await replyGraph(context);
    if (context.oversized.has(selected.thread_key || selected.thread_id)) throw new Error('Reply conversation is too large to check');
    const reachable = replyChainIdsFor(graph, rowMembers(selected, context, scope.threaded));
    for (const [accountId, account] of context.accounts) {
      const ids = [...reachable.get(accountId) || []];
      const paths = context.paths.get(accountId) || [];
      if (!ids.length || !paths.length) continue;
      searches.set(accountId, { account, paths, ids });
      candidates.push(...await imapManager.findReplyDrafts(account, paths, ids));
    }
    const index = { component: indexReplyDrafts(graph, candidates, context.paths), direct: indexDirectReplyDrafts(candidates, context.paths) };
    const draft = rowDraft(selected, context, index, scope.threaded);
    if (!draft || req.query.open !== 'true') return res.json({ draft });
    if (!draft.message_id) throw new Error('This draft has no verifiable Message-ID');
    const search = searches.get(draft.account_id);
    const body = await imapManager.fetchMessageBody(search.account, draft.uid, draft.folder);
    if (body?.html == null && body?.text == null) throw new Error('Could not read the reply draft body');
    const confirmed = await imapManager.confirmReplyDraft(search.account, draft);
    const stillReplies = confirmed && [...headerIds(confirmed.in_reply_to), ...headerIds(confirmed.thread_references)]
      .some(id => search.ids.includes(id));
    if (!confirmed || confirmed.folder !== draft.folder || Number(confirmed.uid) !== Number(draft.uid)
      || confirmed.message_id !== draft.message_id || confirmed.uid_validity !== draft.uid_validity || !stillReplies) return res.status(409).json({ error: 'This reply draft changed on the mail server. Try again.' });
    // Stored as the body route stores it, so the image proxy can serve the draft's remote images
    // (a reply's quoted logos) and the composer never loads them from their senders directly.
    // ComposeModal turns the proxy URLs back into the draft's own references when it saves or
    // sends. Not storing it only leaves those images unshown in the composer, so it does not
    // stop the draft opening.
    await storeFetchedBody(confirmed.id, body).catch(err => console.error('Reply draft body cache failed:', err.message));
    const html = body.html == null ? null : sanitizeEmail(body.html, { preserveDraftSignature: true });
    res.json({ draft: confirmed, body: { ...body,
      html: html && proxyRemoteImages(html, (raw, width) => imageProxyPath(confirmed.id, raw, width)) } });
  } catch (err) {
    console.error('Reply draft lookup failed:', err.message);
    res.status(err.status || 503).json({ error: 'Could not check reply drafts' });
  }
});

// The signature block's style. utils/draftSignature.js in the frontend matches it to recognise a
// block whose marker attribute was lost, so the two must stay in step.
const SIGNATURE_BLOCK_STYLE = 'margin-top:16px;color:#555;font-size:13px';

function sanitizeHeaderValue(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\r\n\0]/g, '').trim();
}

function replyHeader(value, single = false) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || value.length > 8192) throw Object.assign(new Error('Invalid reply header'), { status: 400 });
  const unfolded = value.replace(/\r\n[ \t]+/g, ' ').trim();
  const valid = single ? /^<[^<>\s]+>$/ : /^<[^<>\s]+>(?:[ \t]+<[^<>\s]+>)*$/;
  if (/[\r\n\0]/.test(unfolded) || !valid.test(unfolded)) throw Object.assign(new Error('Invalid reply header'), { status: 400 });
  return unfolded;
}

// Extract { name, email } from an RFC 5322 address string ("Name <email>",
// "<email>", or bare "email") for persisting to_addresses/cc_addresses/bcc_addresses.
function parseAddress(str) {
  if (typeof str !== 'string') return { name: '', email: '' };
  const m = splitNameAngleAddr(str);
  if (m) return { name: m[0].trim().replace(/^"|"$/g, '').trim(), email: m[1].trim().toLowerCase() };
  const bare = str.match(/^\s*<([^>]+)>\s*$/);
  if (bare) return { name: '', email: bare[1].trim().toLowerCase() };
  return { name: '', email: str.trim().toLowerCase() };
}
function mapRecipientList(list) {
  return (Array.isArray(list) ? list : []).filter(Boolean).map(addr => parseAddress(addr));
}

function textToHtml(text) {
  return text.split('\n')
    .map(l => `<p style="margin:0">${l.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') || '&nbsp;'}</p>`)
    .join('');
}

async function buildRawDraft({ accountId, aliasId, to, cc, bcc, subject, body, bodyIsHtml, quotedBody, quotedBodyHtml, editedSignature, inReplyTo, references, attachments = [] }) {
  const replyToId = replyHeader(inReplyTo, true);
  const referenceIds = replyHeader(references) || replyToId;
  const acctResult = await query(
    'SELECT * FROM email_accounts WHERE id = $1',
    [accountId]
  );
  if (!acctResult.rows.length) throw Object.assign(new Error('Account not found'), { status: 404 });
  const account = acctResult.rows[0];

  let fromName = account.sender_name || account.name;
  let fromEmail = account.email_address;
  let fromSignature = account.signature;

  if (aliasId) {
    const aliasResult = await query(
      'SELECT * FROM account_aliases WHERE id = $1 AND account_id = $2',
      [aliasId, accountId]
    );
    if (aliasResult.rows.length) {
      const alias = aliasResult.rows[0];
      fromName = alias.name;
      fromEmail = alias.email;
      if (alias.signature !== null) fromSignature = alias.signature;
    }
  }

  const rawSignature = editedSignature !== undefined ? (editedSignature || null) : fromSignature;
  const effectiveSignature = rawSignature ? sanitizeSignature(rawSignature) : null;

  const sigText = effectiveSignature ? composeHtmlToText(effectiveSignature) : null;

  const bodyText = bodyIsHtml ? composeHtmlToText(body || '') : (body || '');

  const bodyHtml = bodyIsHtml
    ? sanitizeComposeBody(body || '')
    : textToHtml(body || '');

  const rawHtml = bodyHtml +
    // data-mailflow-signature marks the block so reopening this draft can lift the signature
    // back out instead of leaving it in the body and appending a second one. Without it every
    // save/reopen cycle added another copy (#432). Other clients ignore the attribute.
    // A signature turned off in the composer (#555) leaves an empty block, so reopening knows not
    // to add one. It carries the same style as a full block: where the marker attribute does not
    // survive (a body fetched again and sanitized), draftSignature.js still finds the block by
    // that style and reads it as "no separate signature".
    (effectiveSignature ? `<div data-mailflow-signature="1" style="${SIGNATURE_BLOCK_STYLE}">${effectiveSignature}</div>`
      : editedSignature !== undefined ? `<div data-mailflow-signature="1" style="${SIGNATURE_BLOCK_STYLE}"></div>` : '') +
    (quotedBodyHtml || (quotedBody ? textToHtml(quotedBody) : ''));
  const { html: draftHtml, attachments: inlineImageAttachments } = embedInlineDataImages(rawHtml);

  // Stable Message-ID so the appended MIME and the local DB row reference the same
  // message (and a later sync reconciles cleanly).
  const messageId = `<${randomBytes(16).toString('hex')}@${(fromEmail.split('@')[1] || 'mailflow.local')}>`;
  const textBody = sigText ? `${bodyText}\n\n-- \n${sigText}${quotedBody || ''}` : `${bodyText}${quotedBody || ''}`;

  const mailOptions = {
    messageId,
    from: `${fromName} <${fromEmail}>`,
    to: (Array.isArray(to) ? to : [to]).filter(Boolean).join(', ') || undefined,
    cc: (Array.isArray(cc) ? cc : []).filter(Boolean).join(', ') || undefined,
    bcc: (Array.isArray(bcc) ? bcc : []).filter(Boolean).join(', ') || undefined,
    subject: sanitizeHeaderValue(subject || ''),
    ...(replyToId ? { inReplyTo: replyToId } : {}),
    ...(referenceIds ? { references: referenceIds } : {}),
    text: textBody,
    html: draftHtml,
    ...((inlineImageAttachments.length || attachments.length) ? { attachments: [...inlineImageAttachments, ...attachments] } : {}),
  };

  // CRLF, like the Sent copy (renderRawMessage, #365): IMAP APPEND requires it.
  const streamTransport = nodemailer.createTransport({ streamTransport: true, newline: 'windows' });
  const streamInfo = await streamTransport.sendMail(mailOptions);
  const chunks = [];
  await new Promise((resolve, reject) => {
    streamInfo.message.on('data', c => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    streamInfo.message.on('end', resolve);
    streamInfo.message.on('error', reject);
  });
  // rawHtml (pre inline-image embedding) is what the composer should reopen with —
  // inline data: URIs stay editable and getMessageBody serves body_html from the DB.
  const snippet = textBody.replace(/\s+/g, ' ').trim().slice(0, 200);
  return {
    rawMessage: Buffer.concat(chunks),
    account,
    meta: { messageId, fromName, fromEmail, bodyHtml: rawHtml, bodyText: textBody, snippet, inReplyTo: replyToId, references: referenceIds },
  };
}

router.post('/draft', async (req, res) => {
  const { accountId, aliasId, to, cc, bcc, subject, body, bodyIsHtml = false, quotedBody, quotedBodyHtml, editedSignature, existingUid, existingFolder, existingAccountId, inReplyTo, references, attachments: rawAttachments } = req.body;
  if (!accountId) return res.status(400).json({ error: 'accountId required' });

  if (!(await findOwnedAccount(req.session.userId, accountId, { columns: 'id' }))) return res.status(404).json({ error: 'Account not found' });

  let attachments;
  try { attachments = normalizeDraftAttachments(rawAttachments); } catch (err) { return res.status(err.status || 400).json({ error: err.message }); }

  try {
    const { rawMessage, account, meta } = await buildRawDraft({ accountId, aliasId, to, cc, bcc, subject, body, bodyIsHtml, quotedBody, quotedBodyHtml, editedSignature, inReplyTo, references, attachments });

    const draftsFolder = await resolveDraftsFolder(account);
    if (!draftsFolder) return res.status(422).json({ error: 'No Drafts folder found for this account' });

    // Read the old copy's row before the new draft writes its own: after a UIDVALIDITY reset the
    // new one can land on the same uid, and its row would then vouch for itself.
    let replaced = null;
    if (existingUid && existingFolder) {
      try {
        replaced = await findReplacedDraft(req.session.userId, account, draftsFolder, { existingUid, existingFolder, existingAccountId });
      } catch (err) {
        console.error(`Draft: not deleting old uid=${JSON.stringify(existingUid)}: ${err.message}`);
      }
    }

    // APPEND the new draft first so we never lose the message
    let { uid } = await imapManager.appendToFolder(account, draftsFolder, rawMessage, ['\\Draft', '\\Seen']);
    // A server without UIDPLUS does not name the new uid. The composer then had nothing to replace
    // on its next save, and every autosave left one more copy in Drafts. The Message-ID is new for
    // every save, so a SEARCH for it finds this copy and no other.
    if (uid == null) {
      uid = await imapManager.findUidByMessageId(account, draftsFolder, meta.messageId)
        .catch(err => { console.warn(`Draft: could not find the saved draft's uid: ${err.message}`); return null; });
    }

    // Persist a local Drafts row immediately so the composer can reopen this draft
    // (recipient/subject/body) even if the folder re-sync is delayed or fails on a
    // flaky connection. Non-fatal — the append already stored the message on IMAP.
    if (uid != null) {
      try {
        await imapManager.upsertDraftMessageRecord(account, draftsFolder, uid, {
          messageId: meta.messageId,
          subject,
          fromName: meta.fromName,
          fromEmail: meta.fromEmail,
          to: mapRecipientList(to),
          cc: mapRecipientList(cc),
          bcc: mapRecipientList(bcc),
          snippet: meta.snippet,
          // The row has no attachment list, so a draft with files keeps no body here: opening it
          // reads it from the server, parts and all, and the composer gets its attachments.
          bodyHtml: attachments.length ? null : meta.bodyHtml,
          bodyText: attachments.length ? null : meta.bodyText,
          hasAttachments: attachments.length > 0,
          inReplyTo: meta.inReplyTo,
          references: meta.references,
        });
      } catch (rowErr) {
        console.error(`Draft: failed to persist local row uid=${uid}: ${rowErr.message}`);
      }
    }

    // Delete the old draft only after the new one is safely stored.
    if (replaced) {
      try {
        const deleted = await imapManager.permanentDeleteMessage(replaced.account, replaced.uid, replaced.folder, { expectMessageId: replaced.messageId });
        if (!deleted) {
          console.error(`Draft: refusing to delete old uid=${replaced.uid} in folder ${JSON.stringify(replaced.folder)}: the server copy's Message-ID does not match its local row`);
        } else {
          const deletedRows = await query(
            'DELETE FROM messages WHERE account_id = $1 AND uid = $2 AND folder = $3 RETURNING account_id, folder, thread_key',
            [replaced.account.id, replaced.uid, replaced.folder]
          );
          notifyMessageRowsDeleted(replaced.account, deletedRows.rows);
        }
      } catch (delErr) {
        console.error(`Draft: failed to delete old uid=${replaced.uid}: ${delErr.message}`);
      }
    }

    // Unschedule (design 2.4): the scheduled message this draft was made from goes only now that
    // the draft is stored, and only while the composer still holds it, so there is always a copy.
    let scheduledRemoved;
    const fromScheduled = req.body.fromScheduled;
    if (fromScheduled && typeof fromScheduled === 'object' && UUID_RE.test(String(fromScheduled.id))
      && UUID_RE.test(String(fromScheduled.editToken))) {
      const removed = await query(
        `DELETE FROM scheduled_messages
          WHERE id = $1 AND user_id = $2 AND status = 'editing' AND edit_token = $3 RETURNING id`,
        [fromScheduled.id, req.session.userId, fromScheduled.editToken]
      ).catch(err => { console.error(`Draft: could not remove the scheduled message: ${err.message}`); return { rows: [] }; });
      scheduledRemoved = removed.rows.length > 0;
      if (scheduledRemoved) imapManager.broadcast({ type: 'scheduled_changed', id: fromScheduled.id, status: 'deleted' }, req.session.userId);
    }

    noteDraftsChanged(req.session.userId, account.id, draftsFolder);
    res.json({
      uid, folder: draftsFolder,
      ...(req.body.includeIdentity === true ? { messageId: meta.messageId } : {}),
      ...(scheduledRemoved !== undefined ? { scheduledRemoved } : {}),
    });
  } catch (err) {
    console.error('Save draft failed:', err.message);
    res.status(err.status || 500).json({ error: err.message || 'Failed to save draft' });
  }
});

router.delete('/draft/:uid', async (req, res) => {
  const uid = parseInt(req.params.uid, 10);
  if (!uid || !Number.isFinite(uid)) return res.status(400).json({ error: 'Invalid uid' });

  const { accountId, folder } = req.query;
  if (!accountId || !folder) return res.status(400).json({ error: 'accountId and folder required' });

  const account = await findOwnedAccount(req.session.userId, accountId);
  if (!account) return res.status(404).json({ error: 'Account not found' });

  try {
    if (!(await isDraftsPath(account, folder))) {
      return res.status(400).json({ error: 'Folder is not a Drafts folder' });
    }
    // As a delete from the message list, the server copy must still be the row's message. A uid
    // with no row is deleted unchecked: the composer has it from its own save.
    const { rows: [row] } = await query(
      'SELECT message_id, date, from_email, subject FROM messages WHERE account_id = $1 AND uid = $2 AND folder = $3',
      [account.id, uid, folder]
    );
    const deleted = await imapManager.permanentDeleteMessage(account, uid, folder, row ? { expectRow: row } : {});
    if (deleted === false) {
      // Sync never corrects a row whose uid holds another message: drop it and pull the folder.
      console.warn(`Draft: not deleting uid=${uid} in folder ${JSON.stringify(folder)}: the server copy there is not its row's message`);
      const deletedRows = await query('DELETE FROM messages WHERE account_id = $1 AND uid = $2 AND folder = $3 RETURNING account_id, folder, thread_key', [account.id, uid, folder]);
      notifyMessageRowsDeleted(account, deletedRows.rows);
      imapManager.syncFolderOnDemand(account, folder)
        .catch(err => console.warn('post-delete folder sync failed:', err.message));
      noteDraftsChanged(req.session.userId, account.id, folder);
      return res.status(409).json({ error: 'This draft changed on the server and was not deleted. Refresh and try again.' });
    }
    const deletedRows = await query(
      'DELETE FROM messages WHERE account_id = $1 AND uid = $2 AND folder = $3 RETURNING account_id, folder, thread_key',
      [account.id, uid, folder]
    );
    notifyMessageRowsDeleted(account, deletedRows.rows);
    noteDraftsChanged(req.session.userId, account.id, folder);
    res.json({ ok: true });
  } catch (err) {
    console.error('Delete draft failed:', err.message);
    res.status(500).json({ error: err.message || 'Failed to delete draft' });
  }
});

export default router;
