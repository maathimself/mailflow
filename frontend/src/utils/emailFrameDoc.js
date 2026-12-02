// The document an email body is rendered in: the sandboxed frame's srcDoc (MessageBodyView).
//
// A plain function so the dark-mode audit harness (scripts/dark-audit) renders exactly what the
// reader does, from the same code.
//
// The body always renders as sent first: forced light, as every body was before #228. Showing it
// dark happens afterwards, in place, by utils/darkBody.js, which needs the light rendering to
// measure first. For that the document carries two more style elements, switched off
// (media="not all") until used:
//   FRAME_STYLE.dark    the theme's colors, for an email shown with its sender's own dark design
//   FRAME_STYLE.sender  that dark design (the body route's darkCss), after MailFlow's styles so it
//                       wins where it sets something
// The light styles sit in their own element so they can be switched off in turn. Their content
// and position are unchanged: after the email's HTML, so they win the source-order tiebreak.

import { remoteLoadsCsp } from './remoteImagePolicy.js';
import { deferProxiedImages } from './frameLazyImages.js';
import { trailingQuoteNodes } from './aiMessageText.js';

// The default dark theme's colors, for a palette value that is not a plain color.
export const DARK_DEFAULTS = { background: '#0f0f11', text: '#e8e8f0', link: '#8b7cf8', muted: '#9a9ab0', border: '#2a2a35' };

export const FRAME_STYLE = { light: 'mf-frame-light', dark: 'mf-frame-dark', sender: 'mf-sender-dark' };
export const SCALE_WRAPPER = 'mf-scale-wrapper';
// Marks a top-level table wider than the frame (emailFrameFit.js).
export const WIDE_TABLE_ATTR = 'data-mf-wide';

// The class of the <details> holding an email's trailing quoted history (foldQuotedHistory).
export const QUOTED_HISTORY = 'mf-quoted-history';

// Blank text, comments and line breaks between two quote nodes, which fold with them.
const isFiller = node => (node.nodeType === 3 && !node.nodeValue.trim()) || node.nodeType === 8
  || (node.nodeType === 1 && node.tagName === 'BR');

function disclosure(doc, labels) {
  const details = doc.createElement('details');
  details.className = QUOTED_HISTORY;
  const summary = doc.createElement('summary');
  // A label for each state, shown by the frame's stylesheet, which can see [open] where the frame
  // cannot run a script to swap it; the dots are what shows.
  for (const [key, label] of [['show', labels.show], ['hide', labels.hide]]) {
    const span = doc.createElement('span');
    span.className = `${QUOTED_HISTORY}-${key}`;
    span.title = label;
    const text = doc.createElement('span');
    text.className = `${QUOTED_HISTORY}-label`;
    text.textContent = label;
    const dots = doc.createElement('span');
    dots.setAttribute('aria-hidden', 'true');
    dots.textContent = '•••';
    span.append(text, dots);
    summary.appendChild(span);
  }
  details.appendChild(summary);
  return details;
}

// The email's HTML with its trailing quoted history (utils/aiMessageText.js trailingQuoteNodes, the
// detector the AI actions cut with) moved, node for node, into a closed <details>: nothing is
// dropped, and a <details> opens without the script the frame's CSP and sandbox forbid. The HTML
// as given when there is none, or no DOM to find it with. Parsed as the frame parses it, inside a
// div of the body, in a document of its own that runs and loads nothing. `labels`: { show, hide }.
export function foldQuotedHistory(html, { subject = '', labels, doc = globalThis.document } = {}) {
  if (!html || !labels || !doc?.implementation) return html;
  try {
    const inert = doc.implementation.createHTMLDocument('');
    const root = inert.createElement('div');
    root.innerHTML = html;
    // extended: the reader fold is reversible (nothing is dropped), so it detects the cite-stripped
    // attributed blockquotes, attribution elements and unwrapped Outlook runs that the AI cut leaves
    // alone to keep its input at the #647 baseline.
    const nodes = trailingQuoteNodes(root, { subject, extended: true });
    if (!nodes.length) return html;
    // Siblings next to each other (an attribution and its quote) share one toggle.
    const groups = [];
    for (const node of nodes) {
      const group = groups.at(-1);
      let gap = group?.at(-1).nextSibling;
      while (gap && gap !== node && isFiller(gap)) gap = gap.nextSibling;
      if (group && gap === node) group.push(node);
      else groups.push([node]);
    }
    for (const group of groups) {
      const details = disclosure(inert, labels);
      const first = group[0];
      const last = group.at(-1);
      first.parentNode.insertBefore(details, first);
      let node = first;
      while (node) {
        const next = node.nextSibling;
        details.appendChild(node);
        if (node === last) break;
        node = next;
      }
    }
    return root.innerHTML;
  } catch {
    return html;
  }
}

// The sender's dark CSS, if it may be used. It comes from inside a style element, so it cannot
// close one; refuse it if it ever does.
export function usableDarkCss(darkCss) {
  return typeof darkCss === 'string' && !/<\/style/i.test(darkCss) ? darkCss : '';
}

// `remoteImagesBlocked`: the body was served with remote images blocked, so the frame forbids
// remote loads outright; `remoteImagesProxied`: its images come through MailFlow's image proxy, so
// the frame loads images from MailFlow alone (utils/remoteImagePolicy.js). `docKey` (digits) marks
// this document as the one its frame is waiting for (MessageBodyView): the previous email's is
// still there for a moment after it changes.
export function buildFrameDoc({ html, palette = DARK_DEFAULTS, darkCss = '', remoteImagesBlocked = false, remoteImagesProxied = false, docKey = '' }) {
  const css = usableDarkCss(darkCss);
  // index.html marks the app translate="no" so a browser translator cannot break React's DOM,
  // and Chrome's translator carries that into this frame. React renders nothing in here, so the
  // email opts back in at its own root. Not on the <iframe>: there Chrome's translator also
  // rewrites its title, which the app has already localized, and skips an email swapped into
  // the frame later.
  return `<!DOCTYPE html><html translate="yes"><head><meta charset="utf-8">
      <meta name="viewport" content="width=device-width,initial-scale=1">
      <meta name="color-scheme" content="only light">
      <meta http-equiv="Content-Security-Policy" content="script-src 'none'; object-src 'none'; frame-src 'none'; form-action 'none'; style-src 'unsafe-inline';${remoteLoadsCsp(remoteImagesBlocked, remoteImagesProxied)}">
      <base target="_blank">
    </head><body><div id="${SCALE_WRAPPER}" data-mf-doc="${String(docKey).replace(/\D/g, '')}">${
      // Images through the proxy load as the reader nears them (utils/frameLazyImages.js).
      (remoteImagesProxied ? deferProxiedImages(html) : html).replace(/<a(\s)/gi, '<a rel="noopener noreferrer"$1')
    }</div><style>
        /* Injected AFTER email HTML so our rules win the source-order tiebreak
           for same-specificity !important declarations inside the email's own
           <style> blocks (which land in <body> after the email HTML). */
        html, body { height: auto !important; min-height: 0 !important; overflow: hidden !important; }
        body { margin: 0 !important; padding: 0 !important;
               font-family: -apple-system, Arial, sans-serif;
               font-size: 14px; line-height: 1.6;
               word-wrap: break-word; overflow-wrap: break-word; }
        img { max-width: 100% !important; height: auto !important; }
        /* Top-level tables wider than the frame are narrowed to it; the rest keep their own
           width (#757). The fit marks them (emailFrameFit.js): WebKit ignores max-width on a
           table, so this cannot be a max-width. Content that still does not fit is scaled. */
        #mf-scale-wrapper > table[${WIDE_TABLE_ATTR}], #mf-scale-wrapper > center > table[${WIDE_TABLE_ATTR}],
        #mf-scale-wrapper > div > table[${WIDE_TABLE_ATTR}], #mf-scale-wrapper > center > div > table[${WIDE_TABLE_ATTR}] {
          width: 100% !important;
        }
        /* Reset min-width on cells only — not on table elements, because fluid
           grid systems (e.g. Oracle Eloqua "tolkien") set min-width on inline-table
           column elements as a layout fallback when their calc() width resolves to 0. */
        td, th { min-width: 0 !important; }
        td { word-break: break-word; }
        th { overflow-wrap: normal; word-break: normal; }
        pre, code { overflow-x: auto; white-space: pre-wrap; word-break: break-all; }
        details.${QUOTED_HISTORY} > summary { display: inline-block; list-style: none; cursor: pointer; margin: 8px 0;
          padding: 0 6px; height: 12px; line-height: 6px; border-radius: 6px; font-size: 12px; letter-spacing: 1px; }
        details.${QUOTED_HISTORY} > summary::-webkit-details-marker { display: none; }
        details.${QUOTED_HISTORY}[open] > summary > .${QUOTED_HISTORY}-show,
        details.${QUOTED_HISTORY}:not([open]) > summary > .${QUOTED_HISTORY}-hide { display: none; }
        .${QUOTED_HISTORY}-label { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
      </style><style id="${FRAME_STYLE.light}">
        body { background-color: #ffffff !important; color-scheme: light; color: #1a1a1a; }
        a { color: #6366f1; }
        blockquote { border-left: 3px solid #ddd; margin: 0; padding-left: 12px; color: #555; }
        details.${QUOTED_HISTORY} > summary { background: #e8eaed; color: #5f6368; }
      </style><style id="${FRAME_STYLE.dark}" media="not all">
        /* MailFlow's dark background is not !important, so the sender's dark design can set its own. */
        body { background-color: ${palette.background}; color-scheme: dark; color: ${palette.text}; }
        a { color: ${palette.link}; }
        blockquote { border-left: 3px solid ${palette.border}; margin: 0; padding-left: 12px; color: ${palette.muted}; }
        details.${QUOTED_HISTORY} > summary { background: ${palette.border}; color: ${palette.muted}; }
      </style><style id="${FRAME_STYLE.sender}" media="not all">${css}</style></body></html>`;
}
