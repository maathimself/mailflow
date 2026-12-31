import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as undoableAction from './undoableAction.js';

function fakeTimer() {
  let callback;
  let cancelled = false;
  return {
    schedule(fn) {
      callback = fn;
      return 'timer';
    },
    cancel(timer) {
      assert.equal(timer, 'timer');
      cancelled = true;
    },
    async fire() {
      return callback();
    },
    wasCancelled() {
      return cancelled;
    },
  };
}

describe('createUndoableCommit', () => {
  it('cancels a pending commit and runs undo exactly once', async () => {
    assert.equal(typeof undoableAction.createUndoableCommit, 'function');
    const timer = fakeTimer();
    const calls = [];
    const action = undoableAction.createUndoableCommit({
      delayMs: 4500,
      commit: async () => { calls.push('commit'); },
      undo: () => { calls.push('undo'); },
      schedule: timer.schedule,
      cancel: timer.cancel,
    });

    assert.equal(action.undo(), true);
    assert.equal(action.undo(), false);
    await timer.fire();

    assert.equal(timer.wasCancelled(), true);
    assert.deepEqual(calls, ['undo']);
  });

  it('rejects a late undo after the commit has started', async () => {
    assert.equal(typeof undoableAction.createUndoableCommit, 'function');
    const timer = fakeTimer();
    const calls = [];
    const action = undoableAction.createUndoableCommit({
      delayMs: 4500,
      commit: async () => { calls.push('commit'); },
      undo: () => { calls.push('undo'); },
      schedule: timer.schedule,
      cancel: timer.cancel,
    });

    await timer.fire();
    assert.equal(action.undo(), false);

    assert.equal(timer.wasCancelled(), false);
    assert.deepEqual(calls, ['commit']);
  });
});

// Closing or reloading the tab ends the page before an undo window does: the actions still in
// one are run at once (pagehide, and before the screen locks), or they never reach the server.
describe('flushUndoables', () => {
  it('runs every action still in its undo window, once, and none that was undone', async () => {
    const ran = [];
    undoableAction.holdUndoable(() => ran.push('archive'), 60000);
    const moved = undoableAction.holdUndoable(() => ran.push('move'), 60000);
    undoableAction.releaseUndoable(moved);
    undoableAction.flushUndoables();
    undoableAction.flushUndoables();
    assert.deepEqual(ran, ['archive']);
  });

  it('runs a createUndoableCommit commit immediately, and its undo is then refused', async () => {
    const calls = [];
    const action = undoableAction.createUndoableCommit({
      delayMs: 60000,
      commit: async () => { calls.push('commit'); },
      undo: () => calls.push('undo'),
    });
    undoableAction.flushUndoables();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(action.undo(), false);
    assert.deepEqual(calls, ['commit']);
  });

  it('leaves an action that already ran alone', async () => {
    const ran = [];
    undoableAction.holdUndoable(() => ran.push('archive'), 1);
    await new Promise(resolve => setTimeout(resolve, 10));
    undoableAction.flushUndoables();
    assert.deepEqual(ran, ['archive']);
  });
});

// A flush tells the action it is one, so an action that would read something first (a
// conversation) uses what it read when it was taken.
describe('a flushed createUndoableCommit', () => {
  it('is told it is flushing; its own timer is not', async () => {
    const seen = [];
    undoableAction.createUndoableCommit({ delayMs: 60000, commit: async (o) => { seen.push(o?.flushing ?? false); }, undo() {} });
    undoableAction.flushUndoables();
    undoableAction.createUndoableCommit({ delayMs: 1, commit: async (o) => { seen.push(o?.flushing ?? false); }, undo() {} });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(seen, [true, false]);
  });
});

describe('releaseUndoable', () => {
  it('says whether the action was still pending', () => {
    const pending = undoableAction.holdUndoable(() => {}, 60000);
    assert.equal(undoableAction.releaseUndoable(pending), true);
    const flushed = undoableAction.holdUndoable(() => {}, 60000);
    undoableAction.flushUndoables();
    assert.equal(undoableAction.releaseUndoable(flushed), false);
  });
});

describe('settleUndoables (#954)', () => {
  const { holdUndoable, releaseUndoable, registerUndoableSettler, settleUndoables } = undoableAction;

  it('sends every held action at once, not as a flush, and waits for each answer', async () => {
    const log = [];
    let answer;
    const answered = new Promise(resolve => { answer = resolve; });
    holdUndoable(async (options) => { log.push(['move', options]); await answered; log.push('move answered'); }, 60_000);
    const undone = holdUndoable(() => log.push('undone ran'), 60_000);
    releaseUndoable(undone);

    const settling = settleUndoables();
    await Promise.resolve();
    assert.deepEqual(log, [['move', undefined]]);
    let settled = false;
    settling.then(() => { settled = true; });
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(settled, false, 'resolves only once the request is answered');
    answer();
    assert.equal(await settling, true);
    assert.deepEqual(log, [['move', undefined], 'move answered']);
  });

  it('takes the Undo away from what it sent', async () => {
    let runs = 0;
    const id = holdUndoable(() => { runs++; }, 60_000);
    await settleUndoables();
    assert.equal(releaseUndoable(id), false);
    assert.equal(runs, 1);
  });

  it('waits for the requests of registered settlers, and stops asking once unregistered', async () => {
    let calls = 0;
    let finish;
    const unregister = registerUndoableSettler(() => {
      calls++;
      return [new Promise(resolve => { finish = resolve; })];
    });
    try {
      const settling = settleUndoables();
      let settled = false;
      settling.then(() => { settled = true; });
      await new Promise(resolve => setTimeout(resolve, 5));
      assert.equal(settled, false);
      finish();
      assert.equal(await settling, true);
    } finally { unregister(); }
    assert.equal(await settleUndoables(), true);
    assert.equal(calls, 1);
  });

  it('never rejects: a failed or throwing action still settles', async () => {
    holdUndoable(async () => { throw new Error('refused'); }, 60_000);
    holdUndoable(() => { throw new Error('sync throw'); }, 60_000);
    const unregister = registerUndoableSettler(() => { throw new Error('settler throw'); });
    try { assert.equal(await settleUndoables(), true); } finally { unregister(); }
  });

  it('gives up with false after the timeout, so the caller can refuse to go on', async () => {
    let answer;
    holdUndoable(() => new Promise(resolve => { answer = resolve; }), 60_000);
    assert.equal(await settleUndoables({ timeoutMs: 20 }), false);
    // Still unanswered, so a second try waits for it too.
    assert.equal(await settleUndoables({ timeoutMs: 20 }), false);
    answer();
    assert.equal(await settleUndoables({ timeoutMs: 20 }), true);
  });

  it('waits for an action whose timer already fired and whose request is still on its way', async () => {
    let answer;
    const log = [];
    holdUndoable(() => new Promise(resolve => { answer = resolve; }).then(() => log.push('move answered')), 1);
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(typeof answer, 'function', 'the timer fired and sent the move');
    let settled = false;
    const settling = settleUndoables().then(v => { settled = true; return v; });
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(settled, false, 'the empty waits for the move already sent');
    answer();
    assert.equal(await settling, true);
    assert.deepEqual(log, ['move answered']);
  });

  it('waits for work a settler or timer hands to trackUndoable, and forgets it once answered', async () => {
    let answer;
    undoableAction.trackUndoable(new Promise((resolve, reject) => { answer = reject; }));
    assert.equal(await settleUndoables({ timeoutMs: 20 }), false);
    answer(new Error('refused'));
    assert.equal(await settleUndoables({ timeoutMs: 20 }), true);
    assert.equal(await settleUndoables({ timeoutMs: 20 }), true);
  });

  it('resolves true at once with nothing held', async () => {
    assert.equal(await settleUndoables(), true);
  });
});

describe('settleUndoables: actions that start while it waits', () => {
  const { holdUndoable, settleUndoables, tracksUndoable, undoablesPending, flushUndoables, registerUndoableSettler } = undoableAction;
  const tick = (ms = 5) => new Promise(resolve => setTimeout(resolve, ms));

  it('waits for a move still reading its conversation, then sends it', async () => {
    const log = [];
    let read;
    const move = tracksUndoable(async () => {
      await new Promise(resolve => { read = resolve; });
      holdUndoable(async () => { await tick(); log.push('moved'); }, 60_000);
    });
    move();
    assert.equal(undoablesPending(), true, 'the read counts');
    const settling = settleUndoables().then(ok => { log.push(`settled ${ok}`); });
    await tick();
    assert.deepEqual(log, []);
    read();
    await settling;
    assert.deepEqual(log, ['moved', 'settled true']);
    assert.equal(undoablesPending(), false);
  });

  it('sends an action taken during the wait too', async () => {
    const log = [];
    let answer;
    holdUndoable(() => new Promise(resolve => { answer = resolve; }), 60_000);
    const settling = settleUndoables().then(() => log.push('settled'));
    holdUndoable(async () => { log.push('second'); }, 60_000);
    answer();
    await settling;
    assert.deepEqual(log, ['second', 'settled']);
  });

  it('keeps one deadline over all of it', async () => {
    let going = true;
    const again = () => { holdUndoable(async () => { await tick(10); if (going) again(); }, 60_000); };
    again();
    const started = Date.now();
    assert.equal(await settleUndoables({ timeoutMs: 60 }), false);
    assert.ok(Date.now() - started < 1000);
    going = false;
    assert.equal(await settleUndoables(), true);
  });

  it('waits for what a flush sent, as when the screen locks', async () => {
    let answer;
    holdUndoable(() => new Promise(resolve => { answer = resolve; }), 60_000);
    flushUndoables();
    assert.equal(undoablesPending(), true);
    const settling = settleUndoables({ timeoutMs: 20 });
    assert.equal(await settling, false);
    answer();
  });

  it('counts what a settler holds', () => {
    let holds = true;
    const unregister = registerUndoableSettler(() => [], () => holds);
    try { assert.equal(undoablesPending(), true); holds = false; } finally { unregister(); }
  });
});
