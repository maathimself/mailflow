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

// Splits a raw recipient string on commas and line breaks outside "..." and <...>.
// `open` is true when the string ends inside an unclosed quote or angle bracket, so a typed
// comma belongs to the recipient being written ("Smith, John" <john@example.com>).
export function splitRawRecipients(str) {
  if (!str) return { parts: [], open: false };
  const parts = [];
  let current = '';
  let inQuote = false;
  let inAngle = false;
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
    } else if ((ch === ',' || ch === '\r' || ch === '\n') && !inQuote && !inAngle) {
      const trimmed = current.trim();
      if (trimmed) parts.push(trimmed);
      current = '';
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

function stripTrailingFragment(str) {
  const hash = str.indexOf('#');
  if (hash < 0) return str;
  const at = str.indexOf('@');
  return at >= 0 && hash > at ? str.slice(0, hash) : str;
}

// Expands a single `mailto:...` URI into zero or more recipient strings.
// Parses `?to=` manually instead of using URLSearchParams because URLSearchParams turns `+`
// into a space, which would corrupt plus-addressed emails (`alice+tag@example.com`).
function expandMailtoUri(uri, depth = 0) {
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
      if (key !== 'to') continue;
      const val = safeDecode(pair.slice(eq + 1)).trim();
      if (val) out.push(...splitRawRecipients(val).parts);
    }
  }

  return out.flatMap(item => (
    MAILTO_PREFIX.test(item) && item !== trimmed
      ? (depth < MAX_MAILTO_DEPTH ? expandMailtoUri(item, depth + 1) : [])
      : [item]
  ));
}

// Parses a raw recipient string into normalized chips, tracking whether any `mailto:` scheme
// was stripped and whether the raw text ends inside an unclosed quote or angle bracket.
export function parseRecipientList(str) {
  if (!str || typeof str !== 'string') return { parts: [], open: false, strippedMailto: false };

  const trimmed = str.trim();
  if (
    MAILTO_PREFIX.test(trimmed)
    && !/[\r\n]/.test(trimmed)
    && !SECOND_MAILTO_AFTER_COMMA.test(trimmed.slice(7))
  ) {
    return {
      parts: expandMailtoUri(trimmed),
      open: false,
      strippedMailto: true,
    };
  }

  const { parts: rawParts, open } = splitRawRecipients(str);
  const parts = [];
  let strippedMailto = false;

  for (const part of rawParts) {
    if (MAILTO_PREFIX.test(part)) {
      strippedMailto = true;
      parts.push(...expandMailtoUri(part));
      continue;
    }
    const angleMatch = part.match(ANGLE_MAILTO);
    if (angleMatch) {
      strippedMailto = true;
      parts.push(...expandMailtoUri(angleMatch[1]));
      continue;
    }
    const namedMatch = matchNamedMailto(part);
    if (namedMatch) {
      strippedMailto = true;
      const name = namedMatch[1].trim();
      const expanded = expandMailtoUri(namedMatch[2]);
      if (expanded.length === 1 && !/[<>]/.test(expanded[0])) {
        parts.push(`${name} <${expanded[0]}>`);
      } else {
        parts.push(...expanded);
      }
      continue;
    }
    parts.push(part);
  }

  return { parts, open, strippedMailto };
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
export function applyRecipientPaste({ value = '', selectionStart, selectionEnd, pastedText }) {
  if (!pastedText) return null;
  const start = selectionStart ?? value.length;
  const end = selectionEnd ?? value.length;
  const pasted = parseRecipientList(pastedText);
  const inserted = pasted.strippedMailto ? pasted.parts.join(', ') : pastedText;
  const combined = value.slice(0, start) + inserted + value.slice(end);
  const parsed = parseRecipientList(combined);

  if (parsed.parts.length >= 2) {
    return { kind: 'chips', recipients: parsed.parts };
  }
  if (parsed.strippedMailto) {
    const next = parsed.parts[0] || '';
    return { kind: 'value', value: next, caret: next.length };
  }
  if (pasted.strippedMailto) {
    return { kind: 'value', value: combined, caret: start + inserted.length };
  }
  return null;
}
