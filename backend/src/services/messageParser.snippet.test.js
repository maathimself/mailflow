import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { buildSnippetFromHtml, parseMessage, snippetFromBody } from './messageParser.js';

describe('buildSnippetFromHtml', () => {
  it('drops CSS from a style block in the document head', () => {
    const html = '<html><head><style>body{max-width:740px}h1{font-size:30px;color:#000}</style><title>Newsletter</title></head><body><p>Hello</p></body></html>';
    expect(buildSnippetFromHtml(html)).toBe('Hello');
  });

  it('treats an unclosed style block as raw text to end of document (matches browser rendering)', () => {
    // No </style>, so per the HTML spec everything after <style> is style content — a
    // browser renders nothing visible past it, and the snippet is correspondingly empty.
    const html = '<html><head><style>body{max-width:740px}<title>Newsletter</head><body><p>Hello</p></body></html>';
    expect(buildSnippetFromHtml(html)).toBe('');
  });

  it('strips a tag when an attribute contains a greater-than sign', () => {
    const html = '<p style="height:0;margin:0;"><img alt=\'Track Resource\' src="https://example.com/track?a=1>2" /></p><p>Real content here</p>';
    expect(buildSnippetFromHtml(html)).toBe('Real content here');
  });

  it('drops script contents when the block never closes', () => {
    const html = '<p>Visible content</p><script>window.track("<p>hidden marker</p>");';
    expect(buildSnippetFromHtml(html)).toBe('Visible content');
  });

  it('drops HTML comment contents when the comment never closes', () => {
    const html = '<p>Visible content</p><!-- hidden <b>comment marker</b>';
    expect(buildSnippetFromHtml(html)).toBe('Visible content');
  });

  it('drops a dangling tag-open fragment', () => {
    const html = '<p>Visible content</p><img alt="tracking pixel"';
    expect(buildSnippetFromHtml(html)).toBe('Visible content');
  });

  it('strips ordinary HTML tags', () => {
    const html = '<section><p>Hello <strong>ordinary</strong> markup</p><br></section>';
    expect(buildSnippetFromHtml(html)).toBe('Hello ordinary markup');
  });

  it('decodes HTML entities after stripping markup', () => {
    const html = '<p>Fish &amp; chips&nbsp;&hellip; &#x2014; &#169; &quot;yes&quot; &apos;ok&apos; &lt;done&gt;</p>';
    expect(buildSnippetFromHtml(html)).toBe('Fish & chips … — © "yes" \'ok\' <done>');
  });

  it('drops closed HTML comments with their contents', () => {
    const html = '<p>Before</p><!-- hidden production marker --><p>After</p>';
    expect(buildSnippetFromHtml(html)).toBe('Before After');
  });

  it('drops a decorative divider run from visible HTML text', () => {
    const html = '<p>========================================</p><p>Visible content</p>';
    expect(buildSnippetFromHtml(html)).toBe('Visible content');
  });

  it('stays linear on a body of many bare "<" with no ">"', () => {
    // The tag body excludes '<' so an opener can't span across the next one.
    // With the old [^>"'] this was O(n²) — ~15s at 200KB, freezing the sync
    // loop; a return to quadratic scanning is minutes, orders over this bound.
    const html = '<a'.repeat(150000); // ~300KB of bare openers, no '>'
    let fastest = Infinity;
    for (let i = 0; i < 3; i++) {
      const start = performance.now();
      buildSnippetFromHtml(html);
      fastest = Math.min(fastest, performance.now() - start);
    }
    expect(fastest).toBeLessThan(200);
  });
});

describe('snippetFromBody', () => {
  it('keeps a plain-text digest with divider rule lines clean', () => {
    const text = '***************\r\nWeekly Digest\r\n***************\r\n\r\n-----\r\nPosts\r\n-----\r\n\r\nWhat it takes to launch a new product this year\r\n\r\nWe were just about...';
    expect(snippetFromBody(text)).toBe("Weekly Digest Posts What it takes to launch a new product this year We were just about...");
  });

  it('drops bare CSS rule blocks while keeping the visible text', () => {
    const text = 'body{max-width:740px}h1{font-size:30px;color:#000}\n\nWelcome to our newsletter, here is what is new this week.';
    expect(snippetFromBody(text)).toBe('Welcome to our newsletter, here is what is new this week.');
  });

  it('routes an attribute-carrying HTML fragment through the HTML stripper', () => {
    const text = '<p style="height:0;margin:0;"><img alt="Track" src="https://example.com/pixel.gif"></p>\nThanks for your order, it is on its way.';
    expect(snippetFromBody(text)).toBe('Thanks for your order, it is on its way.');
  });

  it('routes a standalone style block through the HTML stripper', () => {
    const text = '<style>body{max-width:740px}</style>Actual content here';
    expect(snippetFromBody(text)).toBe('Actual content here');
  });

  it('keeps prose braces without CSS declaration separators byte-identical', () => {
    const text = 'The set is defined as {1, 2, 3} for this example.';
    expect(snippetFromBody(text)).toBe(text);
  });

  it('keeps an attribute-less HTML tag mentioned in prose byte-identical', () => {
    const text = 'Use the <b> tag for bold; multiply with 2 * 3 and keep snake_case names';
    expect(snippetFromBody(text)).toBe(text);
  });

  it('strips stray closing tags and HTML comments without an HTML fallback', () => {
    const text = 'Before</b> middle <!-- hidden marker -->after';
    expect(snippetFromBody(text)).toBe('Before middle after');
  });

  it('drops a leading decorative divider run', () => {
    const text = '======================================== Learn more about our product and how it can help you save time.';
    expect(snippetFromBody(text)).toBe('Learn more about our product and how it can help you save time.');
  });

  it('keeps two-character signature delimiters and three-character Markdown rules', () => {
    const text = 'Message complete -- Signature follows --- Markdown rule';
    expect(snippetFromBody(text)).toBe(text);
  });

  it('keeps ordinary plain text byte-identical', () => {
    const text = 'Your report is ready for review at 3:00 PM.';
    expect(snippetFromBody(text)).toBe(text);
  });

  it('strips a mid-prose CSS block together with its preceding selector run', () => {
    const text = 'Trouble viewing this email? .preheader { display: none; } Read the highlights below.';
    expect(snippetFromBody(text)).toBe('Read the highlights below.');
  });

  it('strips complete image placeholders and Markdown links but keeps partial ones', () => {
    const text = '[image: Spring sale banner]\n[Shop now](https://shop.example/s) and save [up to 40%](see terms';
    expect(snippetFromBody(text)).toBe('Shop now and save [up to 40%](see terms');
    expect(snippetFromBody('[draft\n[Shop now](https://shop.example/s) today')).toBe('[draft Shop now today');
  });

  // Timing assertions use the fastest of a few runs so GC pauses and cold-JIT
  // noise cannot flake CI; an accidental return to quadratic scanning is
  // orders of magnitude over these thresholds (minutes, not milliseconds).
  function fastestRunMs(fn, runs) {
    let fastest = Infinity;
    for (let i = 0; i < runs; i++) {
      const start = performance.now();
      fn();
      fastest = Math.min(fastest, performance.now() - start);
    }
    return fastest;
  }

  it('finishes a ~200KB brace-free body well under 50ms', () => {
    const text = 'newsletter content with plenty of ordinary prose words here '.repeat(3400);
    const snippet = snippetFromBody(text);
    expect(snippet).toHaveLength(200);
    expect(text.startsWith(snippet)).toBe(true);
    expect(fastestRunMs(() => snippetFromBody(text), 3)).toBeLessThan(50);
  });

  it('stays linear on crafted ~300KB brace-bearing bodies', () => {
    // A lone brace defeats a bare includes() gate; separator runs defeat a
    // bounded scan that still backtracks through the declaration content.
    const loneBrace = 'x{' + 'ordinary prose words here '.repeat(12000);
    const separatorRuns = ('a{' + ';'.repeat(6000)).repeat(50);
    expect(fastestRunMs(() => {
      snippetFromBody(loneBrace);
      snippetFromBody(separatorRuns);
    }, 2)).toBeLessThan(500);
  });

  it('stays linear on crafted bracket-heavy bodies', () => {
    // With the old patterns every unclosed "[" scanned to the end of the body,
    // so each of these took seconds. The link openers break off inside the
    // URL, which covers the "](url)" half of the link pattern.
    const imageOpeners = '[image:'.repeat(40000);
    const bareBrackets = '['.repeat(100000);
    const linkOpeners = '[]('.repeat(50000);
    expect(snippetFromBody(imageOpeners)).toBe(imageOpeners.slice(0, 200));
    expect(fastestRunMs(() => {
      snippetFromBody(imageOpeners);
      snippetFromBody(bareBrackets);
      snippetFromBody(linkOpeners);
    }, 2)).toBeLessThan(500);
  });
});

describe('parseMessage', () => {
  it('prefers the HTML sibling when a text/plain part is degenerate', async () => {
    const text = ' ()\r\n\r\nRelink to \r\n\r\nWe stopped importing transactions from  because we lost connection! To fix this we need you to go through the process of relinking to ?</b> Simply reply...\r\n\r\n<!-- Action -->\r\nGo to my accounts';
    const html = '<html><body><h1>Relink to Examplebank (Canada)</h1><p>Reconnect your account.</p></body></html>';
    const parsed = await parseMessage({
      uid: 1,
      envelope: { subject: 'Relink account', from: [{ name: 'Budget App', address: 'support@budget.example' }] },
      flags: new Set(),
      bodyStructure: {
        type: 'multipart/alternative',
        childNodes: [
          { type: 'text/plain', part: '1.1', encoding: '7bit', parameters: { charset: 'utf-8' } },
          { type: 'text/html', part: '1.2', encoding: '7bit', parameters: { charset: 'utf-8' } },
        ],
      },
      bodyParts: new Map([
        ['1.1', Buffer.from(text)],
        ['1.2', Buffer.from(html)],
      ]),
    });

    expect(parsed.snippet).toContain('Relink to Examplebank (Canada)');
    expect(parsed.snippet).not.toContain('</b>');
    expect(parsed.snippet).not.toContain('<!--');
  });
});

describe('hidden elements in a snippet', () => {
  it.each([
    ['display:none', 'display:none'],
    ['display: none !important', 'display: none !important'],
    ['visibility:hidden', 'margin:0;visibility:hidden'],
    ['max-height:0','display:block;max-height:0;overflow:hidden'],
    ['max-height:0px', 'max-height:0px'],
    ['opacity:0', 'opacity:0'],
    ['uppercase property', 'DISPLAY:NONE'],
  ])('skips an element styled %s', (_name, style) => {
    const html = `<div style="${style}">Preview words</div><p>Real body</p>`;
    expect(buildSnippetFromHtml(html)).toBe('Real body');
  });

  it('skips an element with the hidden attribute', () => {
    expect(buildSnippetFromHtml('<span hidden>Preview words</span><p>Real body</p>')).toBe('Real body');
  });

  it.each([
    'max-height:none',
    'max-height:100px',
    'opacity:0.5',
    'opacity:1',
    'display:block',
    'visibility:visible',
    'mso-hide:none',
    'mso-hide:all',
  ])('keeps an element styled %s', (style) => {
    expect(buildSnippetFromHtml(`<div style="${style}">Shown words</div><p>Real body</p>`)).toBe('Shown words Real body');
  });

  it('skips the whole hidden subtree, however deeply nested', () => {
    const html = '<div style="display:none"><div><table><tr><td><span>Deep preview</span></td></tr></table></div></div><p>Real body</p>';
    expect(buildSnippetFromHtml(html)).toBe('Real body');
  });

  it('resumes after the hidden element when it holds void elements and nested divs', () => {
    const html = '<div style="display:none">One<br><img src="x.gif"><div>Two<hr></div>Three</div><p>Real body</p>';
    expect(buildSnippetFromHtml(html)).toBe('Real body');
  });

  it('resumes after an unclosed hidden paragraph is closed by its parent', () => {
    const html = '<div><p style="display:none">Preview words</div><p>Real body</p>';
    expect(buildSnippetFromHtml(html)).toBe('Real body');
  });

  it('does not treat a hidden void element as a hidden region', () => {
    expect(buildSnippetFromHtml('<img style="display:none" src="p.gif"><p>Real body</p>')).toBe('Real body');
    expect(buildSnippetFromHtml('<br hidden><p>Real body</p>')).toBe('Real body');
  });

  it('skips a hidden element inside an element that is shown', () => {
    expect(buildSnippetFromHtml('<p>Before <span style="display:none">secret</span>after</p>')).toBe('Before after');
  });

  it('keeps content wrapped in mso-hide:all, which only Outlook desktop hides', () => {
    const html = '<div style="mso-hide:all"><table><tr><td>Your invoice for March is ready to view</td></tr></table></div>';
    expect(buildSnippetFromHtml(html)).toBe('Your invoice for March is ready to view');
  });

  it('falls back to the hidden text when the body has no visible text', () => {
    expect(buildSnippetFromHtml('<div style="display:none">Only preview</div>')).toBe('Only preview');
  });

  it('is not run out of fallback room by filler inside an unclosed hidden element', () => {
    const html = `<div style="display:none">${'&nbsp;'.repeat(700)}<p>Your order has shipped</p>`;
    expect(buildSnippetFromHtml(html)).toBe('Your order has shipped');
  });

  it('falls back to the hidden text when the visible text is only a divider', () => {
    expect(buildSnippetFromHtml('<div hidden>Invoice 42</div><p>----</p>')).toBe('Invoice 42');
    expect(buildSnippetFromHtml('<p>----</p><div hidden>Invoice 42</div>')).toBe('Invoice 42');
  });

  it('falls back to the hidden text when an unclosed hidden element swallows the body', () => {
    const html = '<div style="display:none">Preview line here</div><div style="max-height:0">Main body text of the message';
    expect(buildSnippetFromHtml(html)).toBe('Preview line here Main body text of the message');
  });
});

describe('snippetFromBody falls back to hidden text last', () => {
  it('prefers the HTML sibling body when the plain part is hidden-only HTML', () => {
    expect(snippetFromBody('<div style="display:none">Preview only</div>', '<p>Your order has shipped</p>'))
      .toBe('Your order has shipped');
  });

  it('prefers a degenerate plain part over an HTML sibling that is only hidden', () => {
    expect(snippetFromBody('<!-- header -->Your order has shipped', '<div style="display:none">Preview only</div>'))
      .toBe('Your order has shipped');
  });

  it('uses the hidden text of a hidden-only HTML plain part when nothing else is left', () => {
    expect(snippetFromBody('<div style="display:none">Preview only</div>', '')).toBe('Preview only');
  });
});

describe('snippetFromBody with a hidden preheader', () => {
  const html = '<div style="display:none;max-height:0;overflow:hidden">Quarterly report is ready, open it now</div><h1>Report</h1><p>Quarterly report is ready, open it now and read the summary.</p>';

  it('drops the preheader a text/plain part opens with when the body repeats it', () => {
    const text = 'Quarterly report is ready, open it now\nhttps://example.test\n\nREPORT\n\nQuarterly report is ready, open it now and read the summary.';
    expect(snippetFromBody(text, html)).toBe('REPORT Quarterly report is ready, open it now and read the summary.');
  });

  it('matches across line breaks and invisible filler in the plain part', () => {
    const text = 'Quarterly report\n is​ ready, open it‌ now\n\nREPORT\n\nQuarterly report is ready, open it now and read the summary.';
    expect(snippetFromBody(text, html)).toBe('REPORT Quarterly report is ready, open it now and read the summary.');
  });

  it('matches when the body prints a link as "label URL"', () => {
    const text = 'Quarterly report is ready, open it now\n\nQuarterly https://example.test/a?x=1\nreport is ready, open it now and read the summary.';
    expect(snippetFromBody(text, html)).toBe('Quarterly report is ready, open it now and read the summary.');
  });

  it('keeps an opening line that merely equals the preheader but is never repeated', () => {
    const text = 'Quarterly report is ready, open it now\n\nThe totals follow below.';
    expect(snippetFromBody(text, html)).toBe('Quarterly report is ready, open it now The totals follow below.');
  });

  it('keeps a text/plain part that does not open with the preheader', () => {
    const text = 'Hello there\n\nQuarterly report is ready, open it now and read the summary.';
    expect(snippetFromBody(text, html)).toBe('Hello there Quarterly report is ready, open it now and read the summary.');
  });

  it('leaves the text alone when the HTML has no hidden preheader', () => {
    const text = 'Report\n\nQuarterly report is ready.';
    expect(snippetFromBody(text, '<h1>Report</h1><p>Quarterly report is ready.</p>')).toBe('Report Quarterly report is ready.');
  });

  it('keeps one copy when the plain part is nothing but the preheader twice', () => {
    const text = 'Quarterly report is ready, open it now Quarterly report is ready, open it now';
    expect(snippetFromBody(text, html)).toBe('Quarterly report is ready, open it now');
  });
});

describe('a newsletter whose hidden preheader glues its opening paragraphs together', () => {
  // Shaped like real mail: the hidden preview line is the start of the body with the
  // paragraphs run together and cut at 120 characters, and the text/plain part was
  // converted from that HTML, so it opens with the same line.
  const fixture = (name) => readFileSync(new URL(`./__fixtures__/snippet-preheader/${name}`, import.meta.url), 'utf8');
  const cases = [
    ['frost', 'bring the seedlings indoors'],
    ['swap', 'Seed swap moved to Saturday'],
  ];

  it.each(cases)('%s: the HTML snippet shows the update once', (name, sentence) => {
    const snippet = buildSnippetFromHtml(fixture(`newsletter-${name}.html`));
    expect(snippet.split(sentence)).toHaveLength(2);
    expect(snippet).toMatch(/^🌱Garden Club Update #[A-Z]+ #[A-Z]+ /);
  });

  it.each(cases)('%s: the snippet from the text/plain part shows the update once', (name, sentence) => {
    const snippet = snippetFromBody(fixture(`newsletter-${name}.plain`), fixture(`newsletter-${name}.html`));
    expect(snippet.split(sentence)).toHaveLength(2);
    expect(snippet).toMatch(/^🌱GARDEN CLUB UPDATE #[A-Z]+ #[A-Z]+ /);
  });
});
