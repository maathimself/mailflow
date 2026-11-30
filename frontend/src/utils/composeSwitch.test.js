import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createComposeSwitch } from './composeSwitch.js';

const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };

test('pristine switch does not save', async () => {
  let value = 'a'; let calls = 0;
  const c = createComposeSwitch({ snapshot: () => value, save: async () => { calls++; return true; } });
  c.markSaved();
  assert.equal(await c.prepare(), true);
  assert.equal(calls, 0);
});

test('edit during in-flight save requires a second save before switch', async () => {
  let value = 'a'; const first = deferred(); const calls = [];
  const c = createComposeSwitch({ snapshot: () => value, save: async s => { calls.push(s); return calls.length === 1 ? first.promise : true; } });
  c.markSaved(); value = 'b';
  const preparing = c.prepare();
  value = 'c'; first.resolve(true);
  assert.equal(await preparing, true);
  assert.deepEqual(calls, ['b', 'c']);
  assert.equal(c.isDirty(), false);
});

test('failed save keeps the old composer dirty', async () => {
  let value = 'a';
  const c = createComposeSwitch({ snapshot: () => value, save: async () => false });
  c.markSaved(); value = 'b';
  assert.equal(await c.prepare(), false);
  assert.equal(c.isDirty(), true);
});

test('unsupported attachment blocks a dirty switch without saving', async () => {
  let value = 'a'; let calls = 0;
  const c = createComposeSwitch({ snapshot: () => value, unsupported: () => true, save: async () => { calls++; return true; } });
  c.markSaved(); value = 'b';
  assert.equal(await c.prepare(), false);
  assert.equal(calls, 0);
});

test('an explicit save may keep text while attachments stay only in the open editor', async () => {
  let value = 'a'; const calls = [];
  const c = createComposeSwitch({ snapshot: () => value, unsupported: () => true,
    save: async s => { calls.push(s); return true; } });
  c.markSaved(); value = 'b';
  assert.equal(await c.save({ allowUnsupported: true }), true);
  assert.deepEqual(calls, ['b']);
  assert.equal(c.isDirty(), false);
});

test('concurrent switches and manual save serialize one write at a time', async () => {
  let value = 'a'; const first = deferred(); const calls = [];
  const c = createComposeSwitch({ snapshot: () => value, save: async s => { calls.push(s); if (calls.length === 1) await first.promise; return true; } });
  c.markSaved(); value = 'b';
  const manual = c.save(); const switchB = c.prepare();
  value = 'c'; const switchC = c.prepare();
  first.resolve();
  assert.deepEqual(await Promise.all([manual, switchB, switchC]), [true, true, true]);
  assert.deepEqual(calls, ['b', 'c']);
});

// #810: an autosave writes once. Writing until the composer was clean saved again the moment each
// save finished while the user kept typing, every three seconds on Gmail (17 saves in 48s), past
// the autosave's 15s floor (draftAutosave.js).
test('a single save writes once while typing continues, and leaves the newer text dirty', async () => {
  let value = 'a'; const calls = []; const typed = ['bc', 'bcd'];
  // Each save takes long enough for another keystroke; the user stops after two.
  const c = createComposeSwitch({ snapshot: () => value, save: async s => { calls.push(s); if (typed.length) value = typed.shift(); return true; } });
  c.markSaved(); value = 'b';
  assert.equal(await c.save({ once: true }), true);
  assert.deepEqual(calls, ['b']);
  assert.equal(c.isDirty(), true, 'what was typed during the save waits for the next one');
});

test('a save, switch or close during a single save still writes the newest text', async () => {
  let value = 'a'; const first = deferred(); const calls = [];
  const c = createComposeSwitch({ snapshot: () => value, save: async s => { calls.push(s); if (calls.length === 1) await first.promise; return true; } });
  c.markSaved(); value = 'b';
  const auto = c.save({ once: true });
  value = 'c';
  const manual = c.save();
  const switching = c.prepare();
  assert.equal(c.save({ once: true }), manual, 'another single save joins the full one');
  first.resolve();
  assert.deepEqual(await Promise.all([auto, manual, switching]), [true, true, true]);
  assert.deepEqual(calls, ['b', 'c']);
  assert.equal(c.isDirty(), false);
  assert.equal(c.isSaving(), false);
});

test('a single save in progress is what a full save waits for, then the rest is written', async () => {
  let value = 'a'; const first = deferred(); const calls = [];
  const c = createComposeSwitch({ snapshot: () => value, save: async s => { calls.push(s); if (calls.length === 1) return first.promise; return true; } });
  c.markSaved(); value = 'b';
  const auto = c.save({ once: true });
  value = 'c';
  const manual = c.save();
  first.resolve(false);
  assert.equal(await auto, false);
  assert.equal(await manual, true, 'a failed single save does not fail the full one after it');
  assert.deepEqual(calls, ['b', 'c']);
  assert.equal(c.isDirty(), false);
});

test('a single save with nothing changed writes nothing', async () => {
  let calls = 0;
  const c = createComposeSwitch({ snapshot: () => 'a', save: async () => { calls++; return true; } });
  c.markSaved();
  assert.equal(await c.save({ once: true }), true);
  assert.equal(calls, 0);
});
