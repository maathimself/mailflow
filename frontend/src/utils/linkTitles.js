// Where a link in an email goes, shown when the pointer rests on it (#827). An installed app has
// no status bar to show it, and a link's text can say anything.
//
// The tooltip is the address the click opens (MessageBodyView's click handler): an http(s) link as
// the browser parses it, so a look-alike domain shows in its xn-- form, or a mailto link as written.
// A title the sender gave the link, or anything inside it, would show instead, and could claim
// another address, so it is replaced. A link the click does not open gets no tooltip.
export function linkDestination(rawHref) {
  let raw = String(rawHref || '').trim();
  if (raw.startsWith('//')) raw = 'https:' + raw;
  if (/^https?:\/\//i.test(raw)) {
    try { return new URL(raw).href; } catch { return null; }
  }
  if (/^mailto:/i.test(raw)) return raw;
  return null;
}

export function titleLinks(doc) {
  doc?.querySelectorAll?.('a[href]').forEach(anchor => {
    anchor.querySelectorAll('[title]').forEach(inner => inner.removeAttribute('title'));
    const destination = linkDestination(anchor.getAttribute('href'));
    if (destination) anchor.setAttribute('title', destination);
    else anchor.removeAttribute('title');
  });
}
