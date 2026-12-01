import { test } from 'node:test';
import assert from 'node:assert/strict';
import { api } from './api.js';

test('bulk read announces only committed changes, including compatible responses', async () => {
  const oldWindow = globalThis.window, oldFetch = globalThis.fetch;
  globalThis.window = new EventTarget();
  let events = 0, calls = 0, response;
  window.addEventListener('mailflow:read-committed', () => events++);
  globalThis.fetch = async () => { calls++; return { ok: true, status: 200, json: async () => response }; };
  try {
    await api.bulkRead([], true);
    assert.equal(calls, 0);
    response = { updated: [] };
    await api.bulkRead(['a'], true);
    assert.equal(events, 0);
    response = { updated: ['a'] };
    await api.bulkRead(['a'], true);
    assert.equal(events, 1);
    response = { ok: true };
    await api.bulkRead(['a'], false);
    assert.equal(events, 2, 'older servers without updated IDs are treated conservatively');
    globalThis.fetch = async () => { throw new Error('offline'); };
    await assert.rejects(api.bulkRead(['a'], true), /offline/);
    assert.equal(events, 2);
  } finally { globalThis.window = oldWindow; globalThis.fetch = oldFetch; }
});
