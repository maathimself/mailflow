// Height measurement for the email <iframe> in MessagePane.
//
// Why this exists
// ---------------
// The frame is sized to its content so the outer pane owns the only scrollbar.
// The obvious way to measure that content is `documentElement.scrollHeight`, and
// that is a trap: the document element's scroll height is floored by the frame's
// own viewport. Once the frame has been set to N pixels tall, every later
// measurement returns at least N, so the measured height can only ever go up.
// A single over-measurement (a stale document, a mid-load reflow, a transient
// narrow width that triggers the email's mobile media queries) is then permanent,
// and the user sees dead whitespace under the email for as long as it is open.
//
// The fix is to never measure the document element. `wrapper.offsetHeight` and
// `body.scrollHeight` are ordinary layout boxes with no viewport floor, so they
// report the real content height and are free to shrink. That in turn makes it
// safe to apply a height that is smaller than the current one, which is what
// actually clears the whitespace.
//
// Shrinking is safe because content height does not depend on frame height here:
// MessagePane forces `html, body { height: auto !important; min-height: 0 }`, so
// no percentage height resolves against the viewport, and CSS media queries key
// off width, never height. `createHeightController` still carries an oscillation
// guard for anything that slips past that reasoning.

/**
 * Content height of the email, in CSS pixels, measured from sources that are not
 * floored by the iframe viewport.
 *
 * `wrapperOffsetHeight` is the layout height of #mf-scale-wrapper. offsetHeight is
 * used rather than getBoundingClientRect().height because the wrapper may carry a
 * `transform: scale(...)` for wide fixed-layout emails: offsetHeight ignores
 * transforms and so stays in the same (untransformed) space the caller's scale
 * factor expects, while getBoundingClientRect would already have the scale baked
 * in and would double-apply it.
 *
 * `bodyScrollHeight` is a backstop for content that escapes the wrapper box, for
 * example a floated or absolutely positioned element.
 */
export function measureContentHeight({
  wrapperOffsetHeight = 0,
  wrapperOffsetTop = 0,
  bodyScrollHeight = 0,
  bodyOffsetHeight = 0,
} = {}) {
  const n = (v) => (Number.isFinite(v) && v > 0 ? v : 0);
  return Math.max(
    n(wrapperOffsetTop) + n(wrapperOffsetHeight),
    n(bodyScrollHeight),
    n(bodyOffsetHeight),
  );
}

/**
 * Tracks the height applied to the frame and decides when to change it.
 *
 * `next(measured, scale)` returns the height to apply, or null to leave the frame
 * alone. Unlike the previous grow-only ratchet it will return a smaller value, so
 * an over-estimate can be corrected instead of persisting.
 *
 * Guards, in order of how likely they are to matter:
 *   tolerancePx  ignore sub-pixel churn, which otherwise ping-pongs forever
 *                against a ResizeObserver.
 *   oscillation  if a height we have already applied comes back around after
 *                moving away from it, the layout is unstable. Freeze at the
 *                tallest height seen, because too much space is a cosmetic
 *                problem and too little clips the email.
 *   maxCommits   absolute backstop against any feedback loop not caught above.
 */
export function createHeightController({ tolerancePx = 1, maxCommits = 60, historySize = 4 } = {}) {
  let current = null;
  let commits = 0;
  let frozen = false;
  let history = [];

  return {
    get height() { return current; },
    get frozen() { return frozen; },

    // Called when a new document is loaded into the frame. The frame's own height
    // is deliberately NOT seeded into `current`: the whole point is that the next
    // measurement is authoritative even when it is shorter than what is applied.
    reset() {
      current = null;
      commits = 0;
      frozen = false;
      history = [];
    },

    next(measured, scale = 1) {
      if (frozen) return null;
      if (!Number.isFinite(measured) || measured < 0) return null;

      const factor = Number.isFinite(scale) && scale > 0 ? scale : 1;
      const h = Math.max(0, Math.round(measured * factor));

      if (current !== null && Math.abs(h - current) <= tolerancePx) return null;

      // Unstable layout: settle on the tallest height rather than flapping.
      if (history.length >= 2 && history.includes(h) && h !== history[history.length - 1]) {
        frozen = true;
        const tallest = Math.max(...history, h);
        if (current === tallest) return null;
        current = tallest;
        return tallest;
      }

      current = h;
      history.push(h);
      if (history.length > historySize) history.shift();
      if (++commits >= maxCommits) frozen = true;
      return h;
    },
  };
}

/**
 * Make every deferred image in an email document load immediately.
 *
 * Lazy loading is gated on the scroll viewport, and inside an iframe that viewport is the
 * frame's own box, which starts at 300px. Images below it never fetch, so they measure as
 * zero height, so the frame is sized short, which brings the next image into range, which
 * fetches, which grows the content, which resizes the frame. Each step of that staircase
 * costs a network round trip, so an email with several stacked images renders in visible
 * instalments and looks half loaded until it settles. It appears to fix itself on a second
 * visit only because the images are cached by then.
 *
 * Eager loading costs nothing here: the frame has no internal scrolling and is sized to its
 * full content, so every image is on screen regardless. Lazy loading is pure downside.
 *
 * Returns the number of images changed, which is what makes the behaviour testable.
 */
export function forceEagerImages(doc) {
  if (!doc || typeof doc.querySelectorAll !== 'function') return 0;
  let changed = 0;
  for (const img of doc.querySelectorAll('img[loading="lazy" i]')) {
    // setAttribute, not `img.loading = 'eager'`. The property is a reflected IDL attribute
    // in browsers, but relying on that reflection is needless: writing the attribute is
    // what actually changes the element's lazy-load state, and it is observable in any DOM
    // implementation, which is what lets this be tested at all.
    img.setAttribute('loading', 'eager');
    changed++;
  }
  return changed;
}

// A plain size in pixels, as an <img> width or height attribute gives one: "140", "47px".
// Matched on the trimmed value: no repeat in it can overlap another, so a long attribute costs
// one pass.
const PIXEL_SIZE = /^(\d{1,5}(?:\.\d{1,3})?)(?:px)?$/i;
const pixelSize = (value) => {
  const m = PIXEL_SIZE.exec(String(value ?? '').trim());
  return m && Number(m[1]) > 0 ? Number(m[1]) : 0;
};

// The frame's `img { height: auto }` lets an image shrink with the pane, but then the browser
// takes its shape from the file once it loads, not from the width and height the email gives
// it. A spacer, a transparent 1 by 1 image the sender sizes with width="140" height="47", was
// drawn 140 by 140, and blew up the button beside it (#955). Each image the email gives both
// sizes keeps their proportions instead, as other mail clients draw it; an image wider than
// the pane still shrinks, keeping them. A photo whose sizes match its file looks the same.
// Returns how many images it set.
export function keepImageProportions(doc) {
  if (!doc || typeof doc.querySelectorAll !== 'function') return 0;
  let kept = 0;
  for (const img of doc.querySelectorAll('img[width][height]')) {
    const w = pixelSize(img.getAttribute('width'));
    const h = pixelSize(img.getAttribute('height'));
    if (!w || !h) continue;
    img.style.setProperty('aspect-ratio', `${w} / ${h}`);
    kept++;
  }
  return kept;
}

/**
 * Pins the frame's html and body to their content's height.
 *
 * Some marketing emails have inline styles on their <body> tag (e.g. overflow:auto,
 * height:100%) that the HTML parser merges into the iframe's outer <body>. Our
 * injected <style> with !important can't win against inline !important rules.
 * Setting the properties via JS style.setProperty(...,'important') writes them as
 * inline !important, which always beats any same-property inline value from the email.
 */
export function pinFrameRoot(doc) {
  for (const el of [doc.body, doc.documentElement]) {
    if (!el) continue;
    el.style.setProperty('height', 'auto', 'important');
    el.style.setProperty('min-height', '0', 'important');
    el.style.setProperty('overflow-y', 'hidden', 'important');
  }
}

/**
 * Returns a function that expands the frame's nested scroll containers.
 *
 * Expand any nested scroll containers so their full content is visible
 * without internal scrolling. Marketing emails sometimes apply overflow:auto
 * plus a fixed height to inner divs/tds, which makes iOS scroll that element
 * instead of the outer pane container — leaving the sender card pinned like a
 * sticky header.
 *
 * Process in REVERSE document order (deepest elements first) so that when we
 * expand an inner scroll container, the outer container's scrollHeight already
 * reflects the expanded child when we evaluate it — preventing missed outer
 * containers in a single pass.
 *
 * expandedEls tracks which elements we've already expanded so that subsequent
 * calls from image load handlers can re-check and grow them as lazy images add
 * height (an element that was 1 000 px after the first pass may be 3 000 px
 * once all images are loaded).
 */
export function createScrollExpander(doc) {
  const expandedEls = new Set();
  const dv = doc.defaultView;
  // The elements styled to scroll, found on the first pass, deepest first. Later passes (one per
  // image that loads) look at these alone: reading every element's computed style again on each
  // image load cost up to a millisecond or so, dozens of times over in an email full of images.
  let candidates = null;
  return () => {
    if (!dv) return;
    if (!candidates) {
      candidates = Array.from(doc.querySelectorAll('*')).reverse().filter(el => {
        const oy = dv.getComputedStyle(el).overflowY;
        return oy === 'auto' || oy === 'scroll';
      });
    }
    candidates.forEach(el => {
      const isScrollContainer = !expandedEls.has(el) && el.scrollHeight > el.clientHeight + 2;
      const grewAfterExpansion = expandedEls.has(el) && el.scrollHeight > el.clientHeight + 2;
      if (isScrollContainer || grewAfterExpansion) {
        expandedEls.add(el);
        el.style.setProperty('overflow-y', 'hidden', 'important');
        el.style.setProperty('max-height', 'none', 'important');
        el.style.setProperty('height', el.scrollHeight + 'px', 'important');
      }
    });
  };
}
