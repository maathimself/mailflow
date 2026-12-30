import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { measureContentHeight, createHeightController, forceEagerImages, keepImageProportions, pinFrameRoot, createScrollExpander } from './emailFrameHeight.js';

describe('measureContentHeight', () => {
  test('uses the wrapper box, offset by where the wrapper starts', () => {
    assert.equal(measureContentHeight({ wrapperOffsetHeight: 1500, wrapperOffsetTop: 8 }), 1508);
  });

  test('falls back to the body when content escapes the wrapper box', () => {
    // A floated or absolutely positioned element can overflow #mf-scale-wrapper.
    assert.equal(measureContentHeight({ wrapperOffsetHeight: 1200, bodyScrollHeight: 1900 }), 1900);
  });

  test('ignores nonsense values instead of propagating NaN', () => {
    assert.equal(measureContentHeight({ wrapperOffsetHeight: NaN, bodyScrollHeight: 900 }), 900);
    assert.equal(measureContentHeight({ wrapperOffsetHeight: -50, bodyScrollHeight: 900 }), 900);
    assert.equal(measureContentHeight({}), 0);
    assert.equal(measureContentHeight(), 0);
  });

  test('has no viewport floor: a short email measures short no matter how tall the frame is', () => {
    // This is the regression that produced the whitespace. documentElement.scrollHeight
    // would have returned the frame height here; these inputs must not.
    assert.equal(measureContentHeight({ wrapperOffsetHeight: 600, bodyScrollHeight: 600 }), 600);
  });
});

describe('createHeightController', () => {
  test('applies the first measurement', () => {
    const c = createHeightController();
    assert.equal(c.next(1500), 1500);
    assert.equal(c.height, 1500);
  });

  test('grows as lazy images load', () => {
    const c = createHeightController();
    assert.equal(c.next(800), 800);
    assert.equal(c.next(2000), 2000);
    assert.equal(c.next(3400), 3400);
  });

  test('SHRINKS, which the old grow-only ratchet could not do', () => {
    // The whitespace bug in one line: an over-measurement must be correctable.
    const c = createHeightController();
    assert.equal(c.next(4000), 4000); // measured against a stale/taller document
    assert.equal(c.next(1500), 1500); // real content is shorter, so come back down
    assert.equal(c.height, 1500);
  });

  test('ignores sub-pixel churn so a ResizeObserver cannot ping-pong', () => {
    const c = createHeightController({ tolerancePx: 1 });
    assert.equal(c.next(1500), 1500);
    assert.equal(c.next(1500.4), null);
    assert.equal(c.next(1501), null);
    assert.equal(c.next(1503), 1503);
  });

  test('applies the scale factor for wide fixed-layout emails', () => {
    const c = createHeightController();
    assert.equal(c.next(2000, 0.5), 1000);
  });

  test('treats a missing or absurd scale as 1 rather than collapsing the frame', () => {
    const c = createHeightController();
    assert.equal(c.next(1000, 0), 1000);
    assert.equal(c.next(1200, NaN), 1200);
    assert.equal(c.next(1400, undefined), 1400);
  });

  test('rejects unusable measurements without disturbing the applied height', () => {
    const c = createHeightController();
    assert.equal(c.next(1500), 1500);
    assert.equal(c.next(NaN), null);
    assert.equal(c.next(-1), null);
    assert.equal(c.height, 1500);
  });

  test('freezes at the TALLEST height when the layout oscillates, so nothing is clipped', () => {
    const c = createHeightController();
    assert.equal(c.next(1000), 1000);
    assert.equal(c.next(1200), 1200);
    // Back to a height already seen: the layout is flapping.
    assert.equal(c.next(1000), null, 'already applied 1200, so no DOM write is needed');
    assert.equal(c.frozen, true);
    assert.equal(c.height, 1200, 'must settle tall, never clip the email');
    assert.equal(c.next(9999), null, 'frozen controller ignores everything after');
  });

  test('on oscillation, grows back to the tallest when currently sitting shorter', () => {
    const c = createHeightController();
    assert.equal(c.next(1200), 1200);
    assert.equal(c.next(1000), 1000);
    assert.equal(c.next(1200), 1200, 'must re-apply the tall height, not leave content clipped');
    assert.equal(c.frozen, true);
    assert.equal(c.height, 1200);
  });

  test('stops after maxCommits as an absolute loop backstop', () => {
    const c = createHeightController({ maxCommits: 3 });
    assert.equal(c.next(100), 100);
    assert.equal(c.next(200), 200);
    assert.equal(c.next(300), 300);
    assert.equal(c.frozen, true);
    assert.equal(c.next(400), null);
  });

  test('reset clears state for the next email, including a freeze', () => {
    const c = createHeightController({ maxCommits: 1 });
    assert.equal(c.next(4000), 4000);
    assert.equal(c.frozen, true);
    c.reset();
    assert.equal(c.frozen, false);
    assert.equal(c.height, null);
    // Crucially the new email is free to be shorter than the frame currently is.
    assert.equal(c.next(900), 900);
  });

  test('end to end: stale tall document, then the real short email', () => {
    // Reproduces the reported sequence. onLoaded runs against a document that is
    // not the new email (stale or about:blank), then again on the real load.
    const c = createHeightController();
    assert.equal(c.next(measureContentHeight({ wrapperOffsetHeight: 4200 })), 4200);
    c.reset(); // real document arrives
    const real = c.next(measureContentHeight({ wrapperOffsetHeight: 1470, bodyScrollHeight: 1470 }));
    assert.equal(real, 1470, 'no leftover whitespace from the previous measurement');
  });
});

// ── forceEagerImages ────────────────────────────────────────────────────────────────────

describe('forceEagerImages', () => {
  // jsdom rather than a hand-rolled stub so the selector and the loading property behave
  // the way they do in a browser, including the reflection between attribute and property.
  const docFrom = async (html) => {
    const { JSDOM } = await import('jsdom');
    return new JSDOM(`<!doctype html><html><body>${html}</body></html>`).window.document;
  };

  test('flips lazy images to eager', async () => {
    const doc = await docFrom('<img src="a.png" loading="lazy"><img src="b.png" loading="lazy">');
    assert.equal(forceEagerImages(doc), 2);
    const loading = [...doc.querySelectorAll('img')].map(i => i.getAttribute('loading'));
    assert.deepEqual(loading, ['eager', 'eager']);
  });

  test('leaves images that were never lazy alone', async () => {
    const doc = await docFrom('<img src="a.png"><img src="b.png" loading="eager">');
    assert.equal(forceEagerImages(doc), 0);
    assert.equal(doc.querySelectorAll('img')[0].getAttribute('loading'), null,
      'an image with no loading attribute must not gain one');
    assert.equal(doc.querySelectorAll('img')[1].getAttribute('loading'), 'eager');
  });

  test('matches the attribute case-insensitively, as HTML does', async () => {
    const doc = await docFrom('<img src="a.png" loading="LAZY">');
    assert.equal(forceEagerImages(doc), 1);
    assert.equal(doc.querySelector('img').getAttribute('loading'), 'eager');
  });

  test('handles a document with no images', async () => {
    const doc = await docFrom('<p>no pictures here</p>');
    assert.equal(forceEagerImages(doc), 0);
  });

  test('is safe on a missing or unusable document', () => {
    // onLoaded can in principle run against a frame whose document has gone away.
    assert.equal(forceEagerImages(null), 0);
    assert.equal(forceEagerImages(undefined), 0);
    assert.equal(forceEagerImages({}), 0);
  });
});

describe('pinFrameRoot', () => {
  test("pins html and body to their content with inline !important, beating the email's own inline body styles", async () => {
    const { JSDOM } = await import('jsdom');
    const doc = new JSDOM('<!doctype html><html><body style="height:100% !important;overflow:auto"><p>x</p></body></html>').window.document;
    pinFrameRoot(doc);
    for (const el of [doc.body, doc.documentElement]) {
      assert.equal(el.style.getPropertyValue('height'), 'auto');
      assert.equal(el.style.getPropertyPriority('height'), 'important');
      assert.equal(el.style.getPropertyValue('min-height'), '0px');
      assert.equal(el.style.getPropertyValue('overflow-y'), 'hidden');
      assert.equal(el.style.getPropertyPriority('overflow-y'), 'important');
    }
  });
});

// Scroll containers in an email are expanded so the frame shows all of it. Later passes, one per
// image that loads, look only at the elements styled to scroll: reading every element's computed
// style on each image load was the cost.
describe('createScrollExpander', () => {
  test('expands a scroll box, again when it grows, and reads styles once', async () => {
    const { JSDOM } = await import('jsdom');
    const doc = new JSDOM('<div id="box" style="overflow-y:auto;height:100px"><p>x</p></div><p id="plain">y</p>').window.document;
    const box = doc.getElementById('box');
    let content = 500;
    Object.defineProperty(box, 'scrollHeight', { get: () => content });
    Object.defineProperty(box, 'clientHeight', { get: () => Number.parseInt(box.style.height, 10) || 100 });
    let reads = 0;
    const real = doc.defaultView.getComputedStyle.bind(doc.defaultView);
    doc.defaultView.getComputedStyle = (el) => { reads += 1; return real(el); };
    const expand = createScrollExpander(doc);
    expand();
    assert.equal(box.style.height, '500px');
    const firstPass = reads;
    content = 800; // an image inside it loaded
    expand();
    assert.equal(box.style.height, '800px');
    assert.equal(reads, firstPass, 'no computed styles read after the first pass');
  });
});

// ── keepImageProportions (#955) ─────────────────────────────────────────────────────────

describe('keepImageProportions', () => {
  const docFrom = async (html) => {
    const { JSDOM } = await import('jsdom');
    return new JSDOM(`<!doctype html><html><body>${html}</body></html>`).window.document;
  };
  const ratios = (doc) => [...doc.querySelectorAll('img')].map(i => i.style.getPropertyValue('aspect-ratio'));

  test('gives each image both sizes in pixels the proportions of those sizes', async () => {
    const doc = await docFrom('<img src="dot.gif" width="140" height="47"><img src="dot.gif" width="600px" height=" 20 "><img src="p.jpg" width="300.5" height="200">');
    assert.equal(keepImageProportions(doc), 3);
    assert.deepEqual(ratios(doc), ['140 / 47', '600 / 20', '300.5 / 200']);
  });

  test('leaves an image alone without both sizes, with a size that is not plain pixels, or with a zero', async () => {
    const doc = await docFrom([
      '<img src="a" width="140">', '<img src="b" height="47">', '<img src="c" width="100%" height="47">',
      '<img src="d" width="auto" height="47">', '<img src="e" width="0" height="0">', '<img src="f" width="140" height="-3">',
      '<img src="g" width="1e3" height="47">', '<img src="h">',
    ].join(''));
    assert.equal(keepImageProportions(doc), 0);
    assert.deepEqual(ratios(doc), ['', '', '', '', '', '', '', '']);
  });

  test('keeps the rest of an image\'s own style', async () => {
    const doc = await docFrom('<img src="a" width="140" height="47" style="display:block;border:0">');
    keepImageProportions(doc);
    const style = doc.querySelector('img').style;
    assert.equal(style.getPropertyValue('display'), 'block');
    assert.equal(style.getPropertyValue('aspect-ratio'), '140 / 47');
  });

  test('reads a very long attribute in one pass', async () => {
    const doc = await docFrom(`<img src="a" width="1${' '.repeat(200000)}x" height="47">`);
    const started = Date.now();
    assert.equal(keepImageProportions(doc), 0);
    assert.ok(Date.now() - started < 200);
  });

  test('copes with a missing document', () => {
    assert.equal(keepImageProportions(null), 0);
  });
});
