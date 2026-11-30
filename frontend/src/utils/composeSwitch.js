// A save owns the exact editor snapshot it wrote. A newer edit remains dirty until another
// successful save; concurrent autosave, manual save, and selection handoff share one writer.
//
// A save writes until the composer is clean: a switch, a close or the Save button must cover what
// is on screen. An autosave passes `once` and writes one snapshot: written until clean, it saved
// again the moment each save finished while the user kept typing, every three seconds on Gmail
// (#810), and the autosave's own pacing (draftAutosave.js) never got a say. A full save that comes
// in while a single one is running waits for it, then writes what is left.
export function createComposeSwitch({ snapshot, save, unsupported = () => false, unsaved = () => false }) {
  let saved;
  let inFlight = null;
  let inFlightUntilClean = false;
  const current = () => JSON.stringify(snapshot());
  const isDirty = () => unsaved() || current() !== saved;
  const markSaved = (value) => { saved = value === undefined ? current() : JSON.stringify(value); };

  const saveCurrent = ({ force = false, allowUnsupported = false, once = false } = {}) => {
    if (inFlight && (once || inFlightUntilClean)) return inFlight;
    const before = inFlight;
    if (!before) {
      if (!force && !isDirty()) return Promise.resolve(true);
      if (!allowUnsupported && unsupported()) return Promise.resolve(false);
    }
    const work = (async () => {
      try {
        if (before) await before;
        let wrote = false;
        while ((force || isDirty()) && !(once && wrote)) {
          force = false;
          if (!allowUnsupported && unsupported()) return false;
          const value = snapshot();
          const serialized = JSON.stringify(value);
          if (!(await save(value))) return false;
          saved = serialized;
          wrote = true;
        }
        return true;
      } catch {
        return false;
      }
    })();
    inFlight = work;
    inFlightUntilClean = !once;
    work.finally(() => { if (inFlight === work) inFlight = null; });
    return work;
  };

  const prepare = () => unsupported() && isDirty() ? Promise.resolve(false) : saveCurrent();
  return { markSaved, isDirty, save: saveCurrent, prepare,
    waitForIdle: () => inFlight || Promise.resolve(true),
    isSaving: () => Boolean(inFlight) };
}
