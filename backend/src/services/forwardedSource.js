// A message forwarded whole ("Forward as attachment", #466) goes out as its raw source, every
// header kept, because abuse desks need Received, Message-ID and the DKIM headers as they arrived.
// A Sent copy also keeps its Bcc header, though, and attaching it unchanged told the new recipient
// who the original was blind-copied to (#943). This drops Bcc and Resent-Bcc, with their folded
// continuation lines, from the outer header block only. Every other byte stays as it was: a message
// with no such field comes back as the very same Buffer. Messages nested inside the original are
// part of its body and are left alone.
//
// It works on bytes, not a decoded string, so an 8-bit or malformed header can't be re-encoded on
// the way through, and it is one linear pass with no regular expression over the source.

const LF = 0x0a;
const CR = 0x0d;
const SP = 0x20;
const HTAB = 0x09;
const COLON = 0x3a;

const DROPPED = new Set(['bcc', 'resent-bcc']);

// The lower-cased field name of the header line starting at `start`, or null when the line has no
// colon. RFC 5322's obsolete syntax allows whitespace between the name and the colon ("Bcc :").
function fieldName(buf, start, end) {
  let i = start;
  while (i < end && buf[i] !== COLON && buf[i] !== CR && buf[i] !== LF) i++;
  if (i >= end || buf[i] !== COLON) return null;
  let nameEnd = i;
  while (nameEnd > start && (buf[nameEnd - 1] === SP || buf[nameEnd - 1] === HTAB)) nameEnd--;
  // Field names are printable ASCII, so latin1 maps them one byte to one character.
  return buf.toString('latin1', start, nameEnd).toLowerCase();
}

export function stripBlindCopyHeaders(source) {
  if (!Buffer.isBuffer(source) || source.length === 0) return source;
  // No line feed at all (CR-only line ends, which IMAP never sends): the lines can't be told apart,
  // and reading the whole source as one header line could drop all of it. Leave it as it is.
  if (source.indexOf(LF) === -1) return source;
  const keep = []; // [start, end) byte ranges to keep, in order
  let keptFrom = 0;
  let dropping = false;
  let pos = 0;
  let bodyStart = source.length;
  while (pos < source.length) {
    const nl = source.indexOf(LF, pos);
    const lineEnd = nl === -1 ? source.length : nl + 1;
    const contentEnd = nl === -1 ? source.length : (nl > pos && source[nl - 1] === CR ? nl - 1 : nl);
    if (contentEnd === pos && nl !== -1) { // the empty line that ends the header block
      bodyStart = pos;
      break;
    }
    const first = source[pos];
    if (first === SP || first === HTAB) {
      // A folded continuation belongs to the field above it, and goes or stays with it.
    } else {
      const name = fieldName(source, pos, contentEnd);
      const drop = name !== null && DROPPED.has(name);
      if (drop && !dropping) { keep.push([keptFrom, pos]); }
      if (!drop && dropping) { keptFrom = pos; }
      dropping = drop;
    }
    pos = lineEnd;
  }
  if (!keep.length && !dropping) return source; // nothing to drop
  if (!dropping) keep.push([keptFrom, source.length]);
  else if (bodyStart < source.length) keep.push([bodyStart, source.length]);
  return Buffer.concat(keep.filter(([s, e]) => e > s).map(([s, e]) => source.subarray(s, e)));
}
