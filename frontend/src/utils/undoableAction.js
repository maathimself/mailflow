export const UNDO_WINDOW_MS = 4500;
export const UNDO_COMMIT_DELAY_MS = UNDO_WINDOW_MS + 250;

// Every action still in its undo window, by timer. Closing or reloading the tab ends the page
// before the timers fire, and the action would never reach the server (the mail comes back next
// time), so flushUndoables runs them at once: on pagehide, with keepalive requests, and before the
// screen locks. Deletes keep their own flush in MessageList.
const held = new Map();

// How many actions have started since the page loaded. A question asked at one count and answered
// at another was asked before the latest action, whether or not that one is over.
let started = 0;
export const undoablesStarted = () => started;

// setTimeout for an action in its undo window. Cancel it with releaseUndoable. A flush runs it with
// { flushing: true }: the page is about to go (or lock), so the action must send its request
// without first waiting on another one (re-reading a conversation), which would never answer.
export function holdUndoable(run, ms) {
  const id = setTimeout(() => { held.delete(id); trackUndoable(run()); }, ms);
  held.set(id, run);
  started++;
  return id;
}

// An action whose timer has fired is no longer held, but its request may still be on its way: a
// move out of Spam on a slow server. settleUndoables waits for these too, so emptying the folder
// cannot overtake it (#954). Returns the work's promise, settled whether it succeeded or not.
const inFlight = new Set();

export function trackUndoable(work) {
  const tracked = Promise.resolve(work).catch(() => {}).finally(() => inFlight.delete(tracked));
  inFlight.add(tracked);
  started++;
  return tracked;
}

// Wraps a handler that reads something (a conversation's messages) before it holds its action. The
// email has not moved while that read runs, and nothing is held yet, so it counts as in flight.
export function tracksUndoable(handler) {
  return (...args) => {
    const work = handler(...args);
    trackUndoable(work);
    return work;
  };
}

// Cancels a held action. Returns whether it was still pending: false once it has run (its timer
// fired, or a flush sent it), when an Undo can no longer take it back.
export function releaseUndoable(id) {
  clearTimeout(id);
  return held.delete(id);
}

export function flushUndoables() {
  for (const [id, run] of [...held]) {
    releaseUndoable(id);
    try { trackUndoable(run({ flushing: true })); } catch { /* each action handles its own failure */ }
  }
}

// Actions held outside this module (MessageList keeps its own delete timers) register a settler:
// a function that sends them now and returns their requests' promises, and one that says whether
// it holds any.
const settlers = new Map();

export function registerUndoableSettler(settle, holdsAny = () => false) {
  settlers.set(settle, holdsAny);
  return () => settlers.delete(settle);
}

// Whether any action is still being prepared, in its undo window, or sent and not yet answered.
export function undoablesPending() {
  return held.size > 0 || inFlight.size > 0 || [...settlers.values()].some(holdsAny => holdsAny());
}

// Sends every action still in its undo window now, and resolves once their requests, and those of
// actions already sent and not yet answered, have been answered (each action handles its own
// failure, so this never rejects), or after timeoutMs with
// false. For a step that must not overlap them: emptying a folder while an email rescued from it
// is still waiting to be moved out would delete that email for good (#954). Unlike a flush, the
// page stays, so the actions run as they would when their timer fires.
//
// Goes on until nothing is left: an action taken while it waits, or one still reading its
// conversation when it started, is sent and waited for as well.
export async function settleUndoables({ timeoutMs = 20000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  do {
    const runs = [];
    for (const [id, run] of [...held]) {
      releaseUndoable(id);
      try { runs.push(trackUndoable(run())); } catch { /* each action handles its own failure */ }
    }
    for (const settle of [...settlers.keys()]) {
      try { runs.push(...(settle() || [])); } catch { /* as above */ }
    }
    runs.push(...inFlight);
    if (!runs.length) return true;
    let timer;
    const answered = await Promise.race([
      Promise.allSettled(runs).then(() => true),
      new Promise(resolve => { timer = setTimeout(() => resolve(false), Math.max(0, deadline - Date.now())); }),
    ]);
    clearTimeout(timer);
    if (!answered) return false;
  } while (undoablesPending());
  return true;
}

export function createUndoableCommit({
  delayMs = UNDO_WINDOW_MS,
  commit,
  undo,
  schedule = holdUndoable,
  cancel = releaseUndoable,
}) {
  let state = 'pending';
  const timer = schedule(async (options) => {
    if (state !== 'pending') return;
    state = 'committing';
    try {
      await commit(options);
    } finally {
      state = 'committed';
    }
  }, delayMs);

  return {
    undo() {
      if (state !== 'pending') return false;
      state = 'undone';
      cancel(timer);
      undo();
      return true;
    },
  };
}
