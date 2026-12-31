import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bulkDeleteAll } from './bulkDelete.js';

const ids = n => Array.from({ length: n }, (_, i) => `m${i}`);

test('no request carries more than the server accepts, and every id is sent once', async () => {
  const sizes = [];
  const { deleted } = await bulkDeleteAll(ids(1201), async (chunk) => { sizes.push(chunk.length); return { deleted: chunk }; });
  assert.deepEqual(sizes, [500, 500, 201]);
  assert.deepEqual(deleted, ids(1201));
});

test('one failed request leaves out its own ids; all failing rejects', async () => {
  let n = 0;
  const { deleted } = await bulkDeleteAll(ids(600), async (chunk) => { if (n++ === 0) throw new Error('refused'); return { deleted: chunk }; });
  assert.equal(deleted.length, 100);
  await assert.rejects(bulkDeleteAll(ids(600), async () => { throw new Error('refused'); }), /refused/);
});
