import { pickReplyAlias } from './replyAlias.js';
import { api } from './api.js';
import { folderRole } from './folderDisplay.js';

export function initialComposeFocus({ isReply = false, isForward = false } = {}) {
  return isReply && !isForward ? 'editor' : 'to';
}

export function isComposeSendShortcut(event) {
  return event?.key === 'Enter' && !event.repeat && !event.shiftKey && !event.altKey
    && (!!event.ctrlKey !== !!event.metaKey);
}

// Ctrl/Cmd+Shift+Enter opens Send later (#543, design 5.1); it schedules nothing by itself.
export function isSendLaterShortcut(event) {
  return event?.key === 'Enter' && !event.repeat && !!event.shiftKey && !event.altKey
    && (!!event.ctrlKey !== !!event.metaKey);
}

function parseAddressField(raw) {
  try {
    const arr = Array.isArray(raw) ? raw : JSON.parse(raw || '[]');
    return arr.map(a => {
      const email = cleanHeaderValue(a?.email);
      if (!email) return '';
      const name = cleanHeaderValue(a?.name);
      return name ? `${name} <${email}>` : email;
    }).filter(Boolean).join(', ');
  } catch { return ''; }
}

// The quote header of a reply or forward is HTML, and the names, addresses and subject in it
// come from the message, which the sender wrote. Unescaped, "Ann <ann@x.com>" lost its address
// (read as a tag), and a display name could carry markup, such as a remote image that loaded in
// the composer and travelled on in the reply. The plain-text quote keeps them as written.
const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

const cleanHeaderValue = value => String(value ?? '').replace(/[\r\n]+/g, ' ').trim();

function translated(key, t, fallback) {
  const value = typeof t === 'function' ? t(key) : '';
  return typeof value === 'string' && value && value !== key ? value : fallback;
}

function quoteHeaderLines(fields) {
  return Object.entries(fields)
    .map(([label, value]) => [label, cleanHeaderValue(value)])
    .filter(([, value]) => value)
    .map(([label, value]) => `${label}: ${value}`);
}

function outlookQuoteText(fields, body, title) {
  return `\n\n---------- ${title} ----------\n${quoteHeaderLines(fields).join('\n')}\n\n${body}`;
}

function outlookQuoteHtml(fields, bodyHtml) {
  const rows = Object.entries(fields)
    .map(([label, value]) => [label, cleanHeaderValue(value)])
    .filter(([, value]) => value)
    .map(([label, value]) => `<div><strong>${escapeHtml(label)}:</strong> ${escapeHtml(value)}</div>`)
    .join('');
  const header = rows ? `<div style="font-size:12px;line-height:1.5;margin-bottom:8px">${rows}</div>` : '';
  return `<div style="margin-top:12px;color:var(--text-secondary,#666)"><hr class="mailflow-quote-separator" style="border:0;border-top:1px solid var(--border,#ccc);margin:12px 0">${header}${bodyHtml}</div>`;
}

const emailKey = value => typeof value === 'string' ? value.trim().toLowerCase() : '';

function arrayField(raw) {
  try {
    const list = Array.isArray(raw) ? raw : JSON.parse(raw || '[]');
    return Array.isArray(list) ? list : [];
  } catch { return []; }
}

const addressList = raw => arrayField(raw).filter(a => a && emailKey(a.email));

// A conversation row in the grouped list is labeled with its thread's first sender and subject,
// but stands for the thread's newest message: the list query adds that message's own sender and
// subject as reply_from_* and reply_subject. Shown or acted on, the message is its own.
export function rowOwnMessage(row) {
  if (!row || !Object.hasOwn(row, 'reply_from_email')) return row;
  return {
    ...row,
    from_email: row.reply_from_email,
    from_name: row.reply_from_name,
    ...(Object.hasOwn(row, 'reply_subject') ? { subject: row.reply_subject } : {}),
  };
}

const replySender = message => Object.hasOwn(message, 'reply_from_email')
  ? { email: message.reply_from_email, name: message.reply_from_name || '' }
  : { email: message.from_email, name: message.from_name || '' };

// A copy in the account's Sent folder is the user's own, even when it went out from a "Send as" or
// delegated address that MailFlow doesn't list as an alias. `folders` is the store's folder lists by
// account; the store isn't imported here, as backend tests load this file without the frontend's packages.
const SENT_NAMES = /^(?:\[gmail\]\/|\[google mail\]\/)?sent(?:\s+(?:items|mail|messages))?$/i;
function isSentCopy(message, account, folders) {
  if (!message?.folder) return false;
  const folder = (folders?.[message.account_id] || []).find(f => f.path === message.folder);
  const role = folderRole(folder || { path: message.folder }, account?.folder_mappings);
  if (role) return role === 'sent';
  return SENT_NAMES.test(message.folder);
}

export function pickMessageReplyAlias(message, account) {
  const { email } = replySender(message);
  return pickReplyAlias({
    aliases: account?.aliases || [],
    deliveryAddresses: arrayField(message.delivery_addresses).filter(a => typeof a === 'string'),
    toAddresses: addressList(message.to_addresses),
    ccAddresses: addressList(message.cc_addresses),
    fromEmail: typeof email === 'string' ? email : '',
  });
}

export function resolveReplyRecipients(message, account, folders) {
  const owned = new Set([account?.email_address, ...(account?.aliases || []).map(a => a?.email)].map(emailKey).filter(Boolean));
  const unique = (list, excluded = new Set()) => list.filter(a => {
    const key = emailKey(a.email);
    if (excluded.has(key)) return false;
    excluded.add(key);
    return true;
  });
  const to = unique(addressList(message.to_addresses));
  const cc = unique(addressList(message.cc_addresses));
  const external = list => list.filter(a => !owned.has(emailKey(a.email)));
  const from = addressList([replySender(message)]);
  const externalTo = external(to);
  const externalCc = external(cc);
  const externalReplyTo = external(addressList(message.reply_to)).slice(0, 1);
  // Authorship belongs to this account, even when its sent copy carries a team Reply-To. With
  // nobody else in To or Cc, as on a contact form that mails itself, its Reply-To is who to answer.
  const targets = owned.has(emailKey(from[0]?.email)) || isSentCopy(message, account, folders)
    ? (externalTo.length ? externalTo : externalCc.length ? externalCc
      : externalReplyTo.length ? externalReplyTo : to.length ? to : cc)
    : addressList(message.reply_to).slice(0, 1);
  const replyTo = targets.length ? targets : from;
  const extras = unique([...externalTo, ...externalCc], new Set(replyTo.map(a => emailKey(a.email))));
  return { to: replyTo, cc: extras, originalFrom: replyTo, allRecipients: extras };
}

// `aiReply` opens the composer with "Reply with AI" ready for the user's instruction.
export async function openReplyFromMessage(message, { accounts, folders, openCompose, getMessageBody, replyAll = false, aiReply = false, quoteStyle = 'indented', t }) {
  const myAccount = accounts.find(a => a.id === message.account_id);
  const { to: sender, allRecipients } = resolveReplyRecipients(message, myAccount, folders);

  const replyAliasId = pickMessageReplyAlias(message, myAccount);

  const referencesChain = [message.in_reply_to, message.message_id]
    .filter(Boolean).join(' ').trim() || null;
  const rawSubject = (message.subject || '').trim();

  const replyBody = await getMessageBody(message.id).catch(() => null);
  const parsedDate = message.date ? new Date(message.date) : null;
  const replyDate = parsedDate && Number.isFinite(parsedDate.getTime()) ? parsedDate.toLocaleString() : '';
  const replyAuthor = replySender(message);
  const replyEmail = cleanHeaderValue(replyAuthor.email);
  const replySafeName = cleanHeaderValue(replyAuthor.name);
  const replyFromStr = replySafeName && replyEmail
    ? `${replySafeName} <${replyEmail}>`
    : replySafeName || replyEmail;
  const replyHeaders = {
    [translated('compose.from', t, 'From')]: replyFromStr,
    [translated('compose.sentHeader', t, 'Sent')]: replyDate,
    [translated('compose.to', t, 'To')]: parseAddressField(message.to_addresses),
    [translated('compose.cc', t, 'Cc')]: parseAddressField(message.cc_addresses),
    [translated('compose.subject', t, 'Subject')]: cleanHeaderValue(message.subject),
  };
  const quotedText = replyBody?.text
    ? quoteStyle === 'outlook'
      ? outlookQuoteText(replyHeaders, replyBody.text, translated('compose.quoteOriginalMessage', t, 'Original Message'))
      : `\n\n---\nOn ${replyDate}, ${replyFromStr} wrote:\n${replyBody.text.split('\n').map(l => '> ' + l).join('\n')}`
    : '';
  // Quoted as shown, images through MailFlow's proxy, so opening the composer never loads them
  // from the sender; ComposeModal puts the email's own references back when it saves or sends.
  const quotedBodyHtml = replyBody?.html
    ? quoteStyle === 'outlook'
      ? outlookQuoteHtml(replyHeaders, replyBody.html)
      : `<div style="border-left:3px solid var(--border,#ccc);padding-left:12px;margin-top:12px;color:var(--text-secondary,#666)"><p style="margin:0 0 6px;font-size:12px">On ${escapeHtml(replyDate)}, ${escapeHtml(replyFromStr)} wrote:</p>${replyBody.html}</div>`
    : null;

  openCompose({
    to: sender,
    cc: replyAll ? allRecipients : [],
    subject: rawSubject.startsWith('Re:') ? rawSubject : rawSubject ? `Re: ${rawSubject}` : 'Re:',
    body: '',
    quotedBody: quotedText,
    quotedBodyHtml,
    inReplyTo: message.message_id,
    references: referencesChain,
    accountId: message.account_id,
    aliasId: replyAliasId,
    isReply: true,
    isReplyAll: replyAll,
    originalFrom: sender,
    allRecipients,
    threadId: message.thread_id,
    ...(aiReply ? { aiReply: true } : {}),
  });
}

export async function openForwardFromMessage(row, { openCompose, getMessageBody, quoteStyle = 'indented', t }) {
  const message = rowOwnMessage(row);
  let fwdBody = await getMessageBody(message.id).catch(() => null);
  // Large inline images are fitted for reading; a recipient gets them as they were sent.
  if (fwdBody?.inlineImagesFitted) {
    fwdBody = await api.getMessageBody(message.id, Boolean(fwdBody.remoteImagesProxied), { original: true }).catch(() => fwdBody);
  }
  const parsedDate = message.date ? new Date(message.date) : null;
  const fwdDate = parsedDate && Number.isFinite(parsedDate.getTime()) ? parsedDate.toLocaleString() : '';
  const fwdSafeName = cleanHeaderValue(message.from_name);
  const fwdEmail = cleanHeaderValue(message.from_email);
  const fwdFromStr = fwdSafeName && fwdEmail
    ? `${fwdSafeName} <${fwdEmail}>`
    : fwdSafeName || fwdEmail;
  const safeSubject = cleanHeaderValue(message.subject);
  const toStr = parseAddressField(message.to_addresses);
  const ccStr = parseAddressField(message.cc_addresses);

  const fwdHeaders = {
    [translated('compose.from', t, 'From')]: fwdFromStr,
    [translated('compose.sentHeader', t, 'Sent')]: fwdDate,
    [translated('compose.to', t, 'To')]: toStr,
    [translated('compose.cc', t, 'Cc')]: ccStr,
    [translated('compose.subject', t, 'Subject')]: safeSubject,
  };
  const fwdText = quoteStyle === 'outlook'
    ? outlookQuoteText(fwdHeaders, fwdBody?.text || '', translated('compose.quoteForwardedMessage', t, 'Forwarded message'))
    : `\n\n---------- Forwarded message ----------\nFrom: ${fwdFromStr}\nDate: ${fwdDate}\nSubject: ${safeSubject}${toStr ? `\nTo: ${toStr}` : ''}${ccStr ? `\nCc: ${ccStr}` : ''}\n\n${fwdBody?.text || ''}`;
  const fwdHtml = fwdBody?.html
    ? quoteStyle === 'outlook'
      ? outlookQuoteHtml(fwdHeaders, fwdBody.html)
      : `<div style="border-left:3px solid var(--border,#ccc);padding-left:12px;margin-top:12px;color:var(--text-secondary,#666)"><p style="margin:0 0 6px;font-size:12px">---------- Forwarded message ----------<br>From: ${escapeHtml(fwdFromStr)}<br>Date: ${escapeHtml(fwdDate)}<br>Subject: ${escapeHtml(safeSubject)}${toStr ? `<br>To: ${escapeHtml(toStr)}` : ''}${ccStr ? `<br>Cc: ${escapeHtml(ccStr)}` : ''}</p>${fwdBody.html}</div>`
    : null;

  openCompose({
    subject: message.subject?.startsWith('Fwd:') ? message.subject : `Fwd: ${message.subject}`,
    body: '',
    quotedBody: fwdText,
    quotedBodyHtml: fwdHtml,
    accountId: message.account_id,
    isForward: true,
    // A file the HTML also shows (#640) travels in the quoted body, which the server sends as an
    // inline image, so it is not attached a second time. A text-only forward still attaches it.
    forwardedAttachments: (fwdBody?.attachments || []).filter(att => !(fwdBody?.html && att?.shownInline)).map(att => ({
      messageId: message.id,
      part: att.part,
      filename: att.filename || 'attachment',
      type: att.type || 'application/octet-stream',
      size: att.size || 0,
    })),
  });
}

// "Forward as attachment" (#466): the original goes as an .eml attachment with every header
// intact, which is what abuse desks such as SpamCop and IT teams need; an inline forward keeps
// only the body. The server fetches the raw source at send time, so its size is not known here.
export function openForwardAsAttachmentFromMessage(message, { openCompose }) {
  const subject = (message.subject || '').replace(/[\r\n]+/g, ' ');
  openCompose({
    subject: subject.startsWith('Fwd:') ? subject : `Fwd: ${subject}`,
    body: '',
    accountId: message.account_id,
    isForward: true,
    forwardedAttachments: [{
      messageId: message.id,
      asMessage: true,
      // Named as the server will name it: a slash or backslash in the subject becomes "_".
      filename: `${subject.trim().replace(/[/\\]/g, '_') || 'message'}.eml`,
      type: 'message/rfc822',
      size: null,
    }],
  });
}
