// The "Forgot an attachment?" reminder looks only at what the sender wrote (#870). Quoted mail is
// someone else's words: a reply to a message about "the attachment" asks for nothing.
//
// A new reply keeps its quote outside the editor, but a reopened draft brings it back into the
// body: MailFlow's own quote as paragraphs under its "On <date>, <name> wrote:" line, another
// client's as a blockquote, and a plain-text draft's as "> " lines. So the text is read up to the
// first quote header, without blockquotes or "> " lines.

const QUOTE_HEADERS = [
  /^On .+ wrote:\s*$/, // MailFlow's attribution, and Gmail's and Apple Mail's in English
  /^-{2,}\s*Forwarded message\s*-{2,}\s*$/i,
  /^-{2,}\s*Original Message\s*-{2,}\s*$/i,
];

// The written part of plain text: lines before the first quote header, "> " lines left out.
export function writtenText(text) {
  const kept = [];
  for (const line of String(text || '').split('\n')) {
    const trimmed = line.trim();
    if (QUOTE_HEADERS.some(header => header.test(trimmed))) break;
    if (trimmed.startsWith('>')) continue;
    kept.push(line);
  }
  return kept.join('\n');
}

// The written part of the editor's document: its top-level blocks other than blockquotes, one per
// line (a line break inside a block, as in a quote brought back from plain text, is one too), read
// up to the first quote header.
export function writtenEditorText(doc) {
  const lines = [];
  doc?.content?.forEach?.(node => {
    if (node.type?.name === 'blockquote') return;
    lines.push(node.textBetween(0, node.content.size, '\n', '\n'));
  });
  return writtenText(lines.join('\n'));
}

// The written part of HTML typed in the source view: blockquotes left out, then as text.
export function writtenHtmlText(html, { parse = (s) => new DOMParser().parseFromString(s, 'text/html') } = {}) {
  const doc = parse(String(html || ''));
  doc.querySelectorAll('blockquote').forEach(el => el.remove());
  doc.querySelectorAll('br').forEach(el => el.replaceWith('\n'));
  doc.querySelectorAll('p, div, li, h1, h2, h3, h4, h5, h6, tr').forEach(el => el.append('\n'));
  return writtenText(doc.body?.textContent ?? '');
}

export function mentionsAttachment(text, keywords) {
  const lower = String(text || '').toLowerCase();
  return keywords.some(keyword => keyword && lower.includes(keyword.toLowerCase()));
}
