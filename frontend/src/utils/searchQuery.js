// Matches the operator grammar in backend/src/routes/search.js (parseSearchQuery).
export const SEARCH_OPERATOR_PATTERN = /(-?)\b(from|to|subject|has|is|after|before|in):("([^"]*)"|(\S+))/gi;

export function last30DaysToken(now = new Date()) {
  const d = new Date(now);
  d.setDate(d.getDate() - 30);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `after:${year}-${month}-${day}`;
}

function parseOperatorToken(token) {
  const single = new RegExp(`^${SEARCH_OPERATOR_PATTERN.source}$`, 'i');
  const match = single.exec(String(token || '').trim());
  if (!match) return null;
  const negate = match[1] === '-';
  const key = match[2].toLowerCase();
  const value = (match[4] !== undefined ? match[4] : match[5] || '').trim().toLowerCase();
  if (!value) return null;
  return { negate, key, value };
}

function valuesMatch(key, a, b) {
  if (key === 'has' && (a === 'attachment' || a === 'attachments') && (b === 'attachment' || b === 'attachments')) {
    return true;
  }
  return a === b;
}

export function searchTokenActive(query, token) {
  const target = parseOperatorToken(token);
  if (!target || target.negate) return false;
  for (const match of String(query || '').matchAll(SEARCH_OPERATOR_PATTERN)) {
    if (match[1] === '-') continue;
    const key = match[2].toLowerCase();
    if (key !== target.key) continue;
    const value = (match[4] !== undefined ? match[4] : match[5] || '').trim().toLowerCase();
    if (valuesMatch(key, value, target.value)) return true;
  }
  return false;
}

export function toggleSearchToken(query, token) {
  const target = parseOperatorToken(token);
  const raw = String(query || '');
  if (!target) return raw;
  const active = searchTokenActive(raw, token);

  const stripped = raw.replace(SEARCH_OPERATOR_PATTERN, (full, neg, rawKey, _v, quoted, unquoted) => {
    const key = rawKey.toLowerCase();
    if (key !== target.key) return full;
    const isNegated = neg === '-';
    const value = (quoted !== undefined ? quoted : unquoted || '').trim().toLowerCase();

    if (target.key === 'after') {
      if (!isNegated) return ' ';
      if (!active && valuesMatch(key, value, target.value)) return ' ';
      return full;
    }

    if (active) {
      return !isNegated && valuesMatch(key, value, target.value) ? ' ' : full;
    }
    return isNegated && valuesMatch(key, value, target.value) ? ' ' : full;
  }).replace(/\s+/g, ' ').trim();

  if (active) return stripped;
  const trimmedToken = String(token).trim();
  return stripped ? `${stripped} ${trimmedToken}` : trimmedToken;
}
