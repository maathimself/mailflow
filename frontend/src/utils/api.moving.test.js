// Emptying a folder waits for every request that takes mail out of one (#954), whichever feature
// sent it: api.js marks them, so a new caller is covered without knowing about it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';

registerHooks({
  load(url, context, nextLoad) {
    if (url.startsWith('file:') && url.endsWith('.js') && !url.includes('node_modules')) {
      const code = readFileSync(new URL(url), 'utf8');
      if (code.includes('import.meta.env')) return { format: 'module', shortCircuit: true, source: code.replaceAll('import.meta.env', '({})') };
    }
    return nextLoad(url, context);
  },
});
globalThis.window ??= Object.assign(new EventTarget(), { location: { href: 'https://m.invalid/', origin: 'https://m.invalid', pathname: '/' } });
const { api } = await import('./api.js');
const { undoablesPending, settleUndoables } = await import('./undoableAction.js');

const CALLS = {
  deleteMessage: ['m'], bulkDelete: [['m']], bulkMove: [['m'], 'F'], bulkArchive: [['m']], copyMessage: ['m', 'F'], markSpam: ['m'], markHam: ['m'],
  snoozeMessage: ['m', 'x'], unsnoozeMessage: ['m'], gtdDone: ['m', []], gtdClassify: ['m', 's'], gtdUndoClassify: [{}], gtdUnclassify: ['m', 's'],
};

for (const [name, args] of Object.entries(CALLS)) {
  test(`${name} counts until it is answered, and still reports its own failure`, async () => {
    let answer;
    globalThis.fetch = () => new Promise((resolve, reject) => { answer = reject; });
    const sent = api[name](...args);
    const failed = assert.rejects(sent, /offline/);
    assert.equal(undoablesPending(), true);
    await new Promise(r => setTimeout(r, 0));
    answer(new Error('offline'));
    await failed;
    assert.equal(await settleUndoables({ timeoutMs: 1000 }), true);
    assert.equal(undoablesPending(), false);
  });
}
