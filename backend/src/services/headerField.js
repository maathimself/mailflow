// Length caps for header values stored in indexed columns of messages. Their own module, so code
// that only needs a cap does not depend on the parser (tests mock the parser whole).

// messages keeps these in VARCHAR(500) columns. One oversized header (a sender name mis-encoded
// over and over, a runaway Message-ID) made PostgreSQL reject the whole row, so the message never
// imported and every backfill pass retried it (#584). Cut to 500 characters; JavaScript counts UTF-16
// units, which is never fewer than PostgreSQL's characters, and the cut never splits a surrogate pair.
export const MAX_HEADER_FIELD = 500;
export function capHeaderField(value) {
  if (typeof value !== 'string' || value.length <= MAX_HEADER_FIELD) return value;
  const end = value.codePointAt(MAX_HEADER_FIELD - 1) > 0xffff ? MAX_HEADER_FIELD - 1 : MAX_HEADER_FIELD;
  return value.slice(0, end);
}

// The subject is TEXT, but normalized_subject, made from it, sits in a btree index, and a btree entry
// over about 2,700 bytes is refused. A spam subject of several KB made PostgreSQL reject the whole
// row, so the message never imported and every backfill pass retried it (#892). Cut by UTF-8 bytes,
// leaving room for lower() lengthening a few characters; encodeInto never splits a character.
export const MAX_SUBJECT_BYTES = 1500;
const subjectEncoder = new TextEncoder();
const subjectBuffer = new Uint8Array(MAX_SUBJECT_BYTES);
export function capSubject(value) {
  if (typeof value !== 'string' || value.length <= MAX_SUBJECT_BYTES / 4) return value;
  const { read } = subjectEncoder.encodeInto(value, subjectBuffer);
  return read >= value.length ? value : value.slice(0, read);
}
