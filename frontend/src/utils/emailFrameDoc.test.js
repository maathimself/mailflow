import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { buildFrameDoc, foldQuotedHistory, QUOTED_HISTORY, WIDE_TABLE_ATTR } from './emailFrameDoc.js';

const frame = (html) => {
  const { document } = new JSDOM(buildFrameDoc({ html })).window;
  return { document, width: el => document.defaultView.getComputedStyle(el).width };
};

describe('buildFrameDoc: top-level tables (#757)', () => {
  test('a top-level table keeps its own width: not stretched to the frame', () => {
    const { document, width } = frame('<table width="878" align="center"><tr><td>GLS</td></tr></table>');
    assert.notEqual(width(document.querySelector('table')), '100%');
  });

  test('one the fit marked as wider than the frame is narrowed to it, also under a center or div', () => {
    const { document, width } = frame(
      `<table ${WIDE_TABLE_ATTR}><tr><td>a</td></tr></table>`
      + `<center><div><table ${WIDE_TABLE_ATTR}><tr><td>b</td></tr></table></div></center>`);
    for (const t of document.querySelectorAll('table')) assert.equal(width(t), '100%');
  });

  test('a nested table is never narrowed by the frame', () => {
    const { document, width } = frame(`<table><tr><td><table ${WIDE_TABLE_ATTR}><tr><td>x</td></tr></table></td></tr></table>`);
    assert.notEqual(width(document.querySelectorAll('table')[1]), '100%');
  });
});

// The Gmail layout's "•••" (#781): the email's trailing quoted history moved into a <details>.
describe('foldQuotedHistory', () => {
  const { document: doc } = new JSDOM('').window;
  const labels = { show: 'Show trimmed content', hide: 'Hide trimmed content' };
  const fold = (html, subject = 'Re: Lunch') => foldQuotedHistory(html, { subject, labels, doc });
  const PROXY = '/api/mail/messages/00000000-0000-4000-8000-000000000000/image?u=';
  const REPLY = '<div dir="ltr">Sure, noon works<br><img src="cid:sig"></div>'
    + '<div class="gmail_quote gmail_quote_container"><div dir="ltr" class="gmail_attr">On Mon, Jan 5, 2026 at 10:00 Ana &lt;a@x.z&gt; wrote:<br></div>'
    + `<blockquote class="gmail_quote" style="margin:0 0 0 .8ex">Lunch?<img src="${PROXY}1"><div class="gmail_quote">On Sun, Jan 4, 2026 Bo wrote:<blockquote>Hungry</blockquote></div></blockquote></div>`;
  const OUTLOOK = '<div>Noon is good.</div><hr tabindex="-1"><div id="divRplyFwdMsg"><b>From:</b> Ana &lt;ana@example.test&gt;<br>'
    + '<b>Sent:</b> Monday, January 5, 2026 10:00<br><b>Subject:</b> Re: Lunch</div><div>Lunch?</div><div>Ana Example</div>';
  // The document the frame shows, with the toggle's own markup taken out again.
  const unfolded = (html) => {
    const root = doc.createElement('div');
    root.innerHTML = html;
    for (const details of root.querySelectorAll(`details.${QUOTED_HISTORY}`)) {
      details.querySelector(':scope > summary').remove();
      details.replaceWith(...details.childNodes);
    }
    return root.innerHTML;
  };

  test('folds the trailing history, every node kept as it was', () => {
    const out = fold(REPLY);
    const { document: frame } = new JSDOM(buildFrameDoc({ html: out })).window;
    const details = frame.querySelector(`#mf-scale-wrapper > details.${QUOTED_HISTORY}`);
    assert.ok(details);
    assert.equal(details.open, false);
    assert.match(details.textContent, /On Mon, Jan 5, 2026[\s\S]*Lunch\?[\s\S]*Hungry/);
    assert.doesNotMatch(frame.querySelector('#mf-scale-wrapper > div').textContent, /Lunch/);
    assert.equal(unfolded(out), REPLY, 'opening it shows the email exactly as sent');
  });

  test('the toggle reads its state aloud and needs no script', () => {
    const { document: frame } = new JSDOM(buildFrameDoc({ html: fold(REPLY) })).window;
    const summary = frame.querySelector(`details.${QUOTED_HISTORY} > summary`);
    assert.equal(summary.querySelector(`.${QUOTED_HISTORY}-show`).title, labels.show);
    assert.equal(summary.querySelector(`.${QUOTED_HISTORY}-hide`).title, labels.hide);
    assert.match(summary.textContent, /Show trimmed content/);
    assert.equal(frame.querySelectorAll('script').length, 0);
    assert.match(frame.querySelector('meta[http-equiv="Content-Security-Policy"]').content, /script-src 'none'/);
  });

  test('an Apple Mail reply folds its attribution with its quote, in one toggle', () => {
    const apple = '<div>Yes.</div><div>On 5 Jan 2026, at 10:00, Ana &lt;a@x.z&gt; wrote:</div><br><blockquote><div>Lunch?</div></blockquote>';
    const out = fold(apple);
    const root = doc.createElement('div');
    root.innerHTML = out;
    assert.equal(root.querySelectorAll('details').length, 1);
    assert.match(root.querySelector('details').textContent, /On 5 Jan 2026[\s\S]*Lunch\?/);
    assert.equal(unfolded(out), apple);
  });

  test('anything not certainly trailing history is left exactly as sent', () => {
    for (const [html, subject] of [
      [REPLY, 'Fwd: Lunch'],
      [REPLY, 'WG: Mittagessen'],
      ['<p>FYI</p><div class="gmail_quote">---------- Forwarded message ---------<br>From: Ana<br><blockquote>x</blockquote></div>', 'Lunch'],
      ['<p>FYI</p><div class="gmail_quote">-------- Пересланное сообщение --------<br>От: Ana<blockquote>x</blockquote></div>', 'Обед'],
      ['<p>As the saying goes:</p><blockquote>Simplicity is key</blockquote>', 'Re: Lunch'],
      ['<p>Inline.</p><div class="gmail_quote"><blockquote>Q1?</blockquote></div><p>A1.</p>', 'Re: Lunch'],
      ['<div class="gmail_quote"><blockquote>Lunch?</blockquote></div>', 'Re: Lunch'],
      [OUTLOOK, 'FW: Lunch'],
      [OUTLOOK, 'Lunch plans'],
      [`<div>${OUTLOOK}</div><p>And one more thing below.</p>`, 'Re: Lunch'],
      ['<p>Thanks</p><p>From: Ana<br>Sent: Monday<br>Subject: Invoice 42</p><p>Pay by Friday.</p>', 'Re: Lunch'],
    ]) assert.equal(fold(html, subject), html, `${subject}: ${html}`);
  });

  test('an unwrapped Outlook reply folds its rule, header and old body in one toggle, and opens to all of it', () => {
    const out = fold(OUTLOOK, 'RE: Lunch');
    const root = doc.createElement('div');
    root.innerHTML = out;
    const details = root.querySelectorAll(`details.${QUOTED_HISTORY}`);
    assert.equal(details.length, 1);
    assert.match(details[0].textContent, /From: Ana[\s\S]*Subject: Re: Lunch[\s\S]*Lunch\?[\s\S]*Ana Example/);
    assert.ok(details[0].querySelector('hr'), 'the rule above the header goes with it');
    assert.equal(root.firstElementChild.textContent, 'Noon is good.');
    assert.equal(unfolded(out), OUTLOOK, 'opening it shows the email exactly as sent');
    const plain = '<p>Thanks</p><p>From: Ana<br>Sent: Monday<br>Subject: Re: Lunch</p><p>Lunch?</p>';
    assert.equal(unfolded(fold(plain)), plain);
    assert.notEqual(fold(plain), plain);
    // Still the reader's frame: sandbox policy unchanged.
    assert.match(buildFrameDoc({ html: out }), /script-src 'none'/);
  });

  test('remote-image policy is the frame\'s, folded or not', () => {
    const html = fold(REPLY.replace('Lunch?', `${`<img src="${PROXY}0">`.repeat(5)}Lunch?`));
    const doc1 = buildFrameDoc({ html, remoteImagesBlocked: true });
    assert.equal(doc1.match(/Content-Security-Policy" content="([^"]*)"/)[1],
      buildFrameDoc({ html: REPLY, remoteImagesBlocked: true }).match(/Content-Security-Policy" content="([^"]*)"/)[1]);
    // Proxied images past the first few still wait for the reader, inside the fold too.
    assert.match(buildFrameDoc({ html, remoteImagesProxied: true }), /data-mf-src="[^"]*image\?u=1"/);
  });

  test('without labels or a DOM the HTML is unchanged', () => {
    assert.equal(foldQuotedHistory(REPLY, { subject: 'Re: Lunch', doc }), REPLY);
    assert.equal(foldQuotedHistory(REPLY, { subject: 'Re: Lunch', labels, doc: null }), REPLY);
    assert.equal(foldQuotedHistory('', { labels, doc }), '');
  });
});
