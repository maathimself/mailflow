export function senderDomainFromEmail(email) {
  if (typeof email !== 'string') return null;
  const value = email.trim();
  const firstAt = value.indexOf('@');
  if (firstAt <= 0 || firstAt !== value.lastIndexOf('@')) return null;
  const rawDomain = value.slice(firstAt + 1);
  if (!rawDomain || /[/:\\\s?#]/.test(rawDomain)) return null;
  let parsed;
  try { parsed = new URL(`https://${rawDomain}`); }
  catch { return null; }
  const domain = parsed.hostname.toLowerCase().replace(/[.]$/, '');
  if (!domain.includes('.') || /^\d{1,3}(?:[.]\d{1,3}){3}$/.test(domain) || domain.includes(':')) return null;
  const labels = domain.split('.');
  if (labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null;
  return domain;
}

// Which message vouches for the logo, and in which account. A row the list marked names its own
// (bimi_message_id, an explicit null when it has none); an unmarked row, such as a search result,
// asks about its own message once and gets a 404 when there is no logo.
export function avatarBimiTarget(message) {
  if (!message?.id) return {};
  const messageId = Object.hasOwn(message, 'bimi_message_id') ? message.bimi_message_id : message.id;
  return { messageId: messageId || undefined, accountId: message.bimi_account_id ?? message.account_id };
}

export function avatarImageCandidates({ email, hasContactPhoto, gravatarAvatars, senderFavicons, bimiMessageId, bimiAccount }) {
  const trimmed = typeof email === 'string' ? email.trim() : '';
  if (!trimmed) return [];
  const candidates = [];
  if (hasContactPhoto !== false) {
    candidates.push({ kind: 'contact', src: `/api/contacts/photo?email=${encodeURIComponent(trimmed)}` });
  }
  if (bimiMessageId) {
    candidates.push({ kind: 'bimi', src: `/api/mail/messages/${encodeURIComponent(bimiMessageId)}/bimi` });
  }
  // On a BIMI account a message without a verified logo shows initials, not a third-party image.
  if (bimiAccount) return candidates;
  if (gravatarAvatars) {
    candidates.push({ kind: 'gravatar', src: `/api/contacts/gravatar?email=${encodeURIComponent(trimmed)}` });
  }
  if (senderFavicons) {
    const domain = senderDomainFromEmail(trimmed);
    if (domain) candidates.push({ kind: 'favicon', src: `/api/sender-favicons/${encodeURIComponent(domain)}` });
  }
  return candidates;
}
