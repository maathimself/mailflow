// Parsing and paste handling for recipient inputs (To / Cc / Bcc).
//
// Splits comma- and newline-separated recipient lists outside quoted display names and angle
// brackets, and strips `mailto:` URI prefixes (plus percent-encoding and non-recipient query
// parameters) so copying an email link pastes the clean address automatically.

function safeDecode(str) {
  try {
    return decodeURIComponent(str);
  } catch {
    return str;
  }
}

// A recipient as "Name <address>". A display name with a comma, quote or angle bracket is quoted
// (quotes inside it dropped: the splitter doesn't read backslash escapes), so splitting a list at
// its commas keeps it one recipient (#224, #956). The backend parses the quoted form.
export function formatRecipient(name, email) {
  const clean = String(name || '').replace(/[\r\n]+/g, ' ').trim();
  if (!clean || !email) return email || clean;
  return `${/[",<>]/.test(clean) ? `"${clean.replace(/"/g, '')}"` : clean} <${email}>`;
}

// One recipient written as `Name, With Comma <address>` without quotes, as recipients picked from
// suggestions were saved before #956: the name gets its quotes. Anything else comes back as it was,
// including two recipients ("a@x.test, B <b@x.test>"), whose first part has an @.
// Index and character-class checks only: a single regex for this backtracks quadratically on a
// long run of commas.
export function quoteRecipientName(text) {
  const s = String(text).trim();
  const open = s.lastIndexOf('<');
  if (open <= 0 || !s.endsWith('>')) return text;
  const name = s.slice(0, open).trim();
  const address = s.slice(open + 1, -1);
  if (!name.includes(',') || /["<>@]/.test(name)) return text;
  if (/[<>\s]/.test(address) || !address.includes('@') || address.startsWith('@') || address.endsWith('@')) return text;
  return formatRecipient(name, address);
}

// Splits a raw recipient string on commas and line breaks outside "..." and <...>.
// `open` is true when the string ends inside an unclosed quote or angle bracket, so a typed
// comma belongs to the recipient being written ("Smith, John" <john@example.com>).
// In the query of a bare `mailto:` URI (`mailto:a@x.com?cc=b@x.com,c@x.com`) a comma is part of
// the URI unless whitespace or another `mailto:` follows it: a URI holds no raw space. Split there,
// `c@x.com` became a recipient of the field pasted into, a Bcc one shown to everyone.
export function splitRawRecipients(str) {
  if (!str) return { parts: [], open: false };
  const parts = [];
  let current = '';
  let inQuote = false;
  let inAngle = false;
  // Whether the piece being read is a mailto: URI past its `?`, worked out once per piece.
  let inMailtoQuery = false;
  let queryChecked = false;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '"' && !inAngle) {
      inQuote = !inQuote;
      current += ch;
    } else if (ch === '<' && !inQuote) {
      inAngle = true;
      current += ch;
    } else if (ch === '>' && !inQuote) {
      inAngle = false;
      current += ch;
    } else if (ch === '?' && !inQuote && !inAngle && !queryChecked) {
      queryChecked = true;
      inMailtoQuery = MAILTO_PREFIX.test(current.trimStart());
      current += ch;
    } else if (ch === ',' && inMailtoQuery && !inQuote && !inAngle
      && str[i + 1] !== undefined && !/\s/.test(str[i + 1])
      && str.slice(i + 1, i + 8).toLowerCase() !== 'mailto:') {
      current += ch;
    } else if ((ch === ',' || ch === '\r' || ch === '\n') && !inQuote && !inAngle) {
      const trimmed = current.trim();
      if (trimmed) parts.push(trimmed);
      current = '';
      inMailtoQuery = false;
      queryChecked = false;
    } else {
      current += ch;
    }
  }
  const trimmed = current.trim();
  if (trimmed) parts.push(trimmed);
  return { parts, open: inQuote || inAngle };
}

const MAILTO_PREFIX = /^(?:mailto:\s*(?:\/\/)?)+/i;
const ANGLE_MAILTO = /^<\s*(mailto:[^>]*)>$/i;
// Detects another `mailto:` token after a comma so a list of separate mailto URIs splits
// first, while a single mailto URI with a comma inside `?subject=Hello, world` stays whole
// until its query string is dropped.
// Written so no part can rescan a long run of spaces (linear on any input).
const SECOND_MAILTO_AFTER_COMMA = /,(?:[^,<]*<)?\s*mailto:/i;
// A `to=` value can hold another mailto URI; nesting deeper than this is dropped.
const MAX_MAILTO_DEPTH = 3;

// `Name <mailto:...>`: split at the last `<` instead of a regex, which slowed down
// quadratically on long runs of spaces.
function matchNamedMailto(part) {
  if (!part.endsWith('>')) return null;
  const lt = part.lastIndexOf('<');
  if (lt <= 0) return null;
  const uri = part.slice(lt + 1, -1).trim();
  const name = part.slice(0, lt).trim();
  if (!name || !/^mailto:/i.test(uri)) return null;
  return [part, name, uri];
}

// A piece that is a whole recipient on its own: `b@example.com` or `Bob <b@example.com>`. URI
// characters (`?&=%#`) mean it is still part of the URI: `mailto:a@x.com, b@x.com?subject=Hi`.
const BARE_ADDRESS = /^[^\s@,<>"?&=%#]+@[^\s@,<>"?&=%#]+$/;
function looksLikeRecipient(part) {
  if (BARE_ADDRESS.test(part)) return true;
  if (!part.endsWith('>')) return false;
  const lt = part.lastIndexOf('<');
  return lt >= 0 && BARE_ADDRESS.test(part.slice(lt + 1, -1).trim());
}

// True when a mailto URI is followed by another recipient: `mailto:a?subject=Hi, Bob <b@x.com>`.
// A URI cannot hold a raw space, so only a comma followed by whitespace can end it; a comma
// inside it (`?to=b@x.com,c@x.com&subject=Hi`) never is. Plain words after such a comma stay
// with the subject, as before (`?subject=Hello, world`). One pass, each piece sliced once.
function recipientAfterMailto(str) {
  let inQuote = false;
  let inAngle = false;
  let start = -1;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '"' && !inAngle) inQuote = !inQuote;
    else if (ch === '<' && !inQuote) inAngle = true;
    else if (ch === '>' && !inQuote) inAngle = false;
    else if (ch === ',' && !inQuote && !inAngle) {
      if (start >= 0 && looksLikeRecipient(str.slice(start, i).trim())) return true;
      start = /\s/.test(str[i + 1] || '') ? i + 1 : -1;
    }
  }
  return start >= 0 && looksLikeRecipient(str.slice(start).trim());
}

function stripTrailingFragment(str) {
  const hash = str.indexOf('#');
  if (hash < 0) return str;
  const at = str.indexOf('@');
  return at >= 0 && hash > at ? str.slice(0, hash) : str;
}

// Expands a single `mailto:...` URI into zero or more recipient strings.
// Parses `?to=` manually instead of using URLSearchParams because URLSearchParams turns `+`
// into a space, which would corrupt plus-addressed emails (`alice+tag@example.com`).
// `cc=` and `bcc=` recipients go into `copies` ({ cc, bcc }), for the field they name: added to
// the field pasted into, a Bcc address would be shown to everyone, and left out they were lost.
function expandMailtoUri(uri, depth = 0, copies = null) {
  const trimmed = uri.trim();
  const rest = trimmed.replace(MAILTO_PREFIX, '');
  if (!rest) return [];

  const qIdx = rest.indexOf('?');
  const pathRaw = qIdx >= 0 ? rest.slice(0, qIdx) : rest;
  const queryRaw = qIdx >= 0 ? rest.slice(qIdx + 1).split('#')[0] : '';

  const out = [];
  const decodedPath = safeDecode(stripTrailingFragment(pathRaw)).trim();
  if (decodedPath) {
    out.push(...splitRawRecipients(decodedPath).parts);
  }

  if (queryRaw) {
    for (const pair of queryRaw.split('&')) {
      if (!pair) continue;
      const eq = pair.indexOf('=');
      if (eq < 0) continue;
      const key = safeDecode(pair.slice(0, eq)).trim().toLowerCase();
      if (key !== 'to' && key !== 'cc' && key !== 'bcc') continue;
      if (key !== 'to' && !copies) continue;
      const val = safeDecode(pair.slice(eq + 1)).trim();
      if (!val) continue;
      if (key === 'to') out.push(...splitRawRecipients(val).parts);
      else copies[key].push(...splitRawRecipients(val).parts.filter(item => !MAILTO_PREFIX.test(item)));
    }
  }

  return out.flatMap(item => (
    MAILTO_PREFIX.test(item) && item !== trimmed
      ? (depth < MAX_MAILTO_DEPTH ? expandMailtoUri(item, depth + 1, copies) : [])
      : [item]
  ));
}

// Parses a raw recipient string into normalized chips, tracking whether any `mailto:` scheme
// was stripped and whether the raw text ends inside an unclosed quote or angle bracket.
// `cc` and `bcc` are the recipients `mailto:` URIs in it name for those fields.
export function parseRecipientList(str) {
  if (!str || typeof str !== 'string') return { parts: [], open: false, strippedMailto: false, cc: [], bcc: [] };
  const copies = { cc: [], bcc: [] };

  const trimmed = str.trim();
  if (
    MAILTO_PREFIX.test(trimmed)
    && !/[\r\n]/.test(trimmed)
    && !SECOND_MAILTO_AFTER_COMMA.test(trimmed.slice(7))
    && !recipientAfterMailto(trimmed)
  ) {
    return {
      parts: expandMailtoUri(trimmed, 0, copies),
      open: false,
      strippedMailto: true,
      ...copies,
    };
  }

  const { parts: rawParts, open } = splitRawRecipients(str);
  const parts = [];
  let strippedMailto = false;

  for (const part of rawParts) {
    if (MAILTO_PREFIX.test(part)) {
      strippedMailto = true;
      parts.push(...expandMailtoUri(part, 0, copies));
      continue;
    }
    const angleMatch = part.match(ANGLE_MAILTO);
    if (angleMatch) {
      strippedMailto = true;
      parts.push(...expandMailtoUri(angleMatch[1], 0, copies));
      continue;
    }
    const namedMatch = matchNamedMailto(part);
    if (namedMatch) {
      strippedMailto = true;
      const name = namedMatch[1].trim();
      const expanded = expandMailtoUri(namedMatch[2], 0, copies);
      if (expanded.length === 1 && !/[<>]/.test(expanded[0])) {
        parts.push(formatRecipient(name, expanded[0]));
      } else {
        parts.push(...expanded);
      }
      continue;
    }
    parts.push(part);
  }

  return { parts, open, strippedMailto, ...copies };
}

// True for text that is a mailto: prefix still waiting for its address (`mailto:`, or
// `mailto:?subject=Hi`). Leaving the field must not throw it away (#925).
export function isUnfinishedMailto(str) {
  if (!str || typeof str !== 'string') return false;
  const trimmed = str.trim();
  if (!MAILTO_PREFIX.test(trimmed)) return false;
  const parsed = parseRecipientList(trimmed);
  return parsed.parts.length === 0 && parsed.cc.length === 0 && parsed.bcc.length === 0;
}

export function readPastedRecipientText(clipboardData) {
  if (!clipboardData) return '';
  const plain = clipboardData.getData('text/plain');
  if (plain) return plain;
  const uriList = clipboardData.getData('text/uri-list');
  if (!uriList) return '';
  // RFC 2483 text/uri-list: ignore `#` comment lines and join URIs.
  return uriList
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line && !line.startsWith('#'))
    .join(', ');
}

// Plans the result of pasting `pastedText` into a recipient input holding `value`
// with selection [selectionStart, selectionEnd].
//
// Returns:
//   null                                           -> let the browser paste normally
//   { kind: 'chips', recipients: string[] }        -> commit multiple recipients immediately
//   { kind: 'value', value: string, caret: number } -> replace input text (e.g. mailto: stripped)
// Either kind also carries `cc` and `bcc`: what a pasted `mailto:` names for those fields.
export function applyRecipientPaste({ value = '', selectionStart, selectionEnd, pastedText }) {
  if (!pastedText) return null;
  const start = selectionStart ?? value.length;
  const end = selectionEnd ?? value.length;
  const pasted = parseRecipientList(pastedText);
  const inserted = pasted.strippedMailto ? pasted.parts.join(', ') : pastedText;
  const combined = value.slice(0, start) + inserted + value.slice(end);
  const parsed = parseRecipientList(combined);
  // A stripped paste no longer holds its query in `combined`, so its own parse has the copies.
  const { cc, bcc } = pasted.strippedMailto ? pasted : parsed;

  if (parsed.parts.length >= 2) {
    return { kind: 'chips', recipients: parsed.parts, cc, bcc };
  }
  if (parsed.strippedMailto) {
    const next = parsed.parts[0] || '';
    return { kind: 'value', value: next, caret: next.length, cc, bcc };
  }
  if (pasted.strippedMailto) {
    return { kind: 'value', value: combined, caret: start + inserted.length, cc, bcc };
  }
  return null;
}
