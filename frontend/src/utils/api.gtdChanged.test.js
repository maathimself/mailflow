import test from 'node:test';
import assert from 'node:assert/strict';
import { api } from './api.js';

// The server marks a GTD label refusal whose row named another message with `changed` (#665), and
// the callers tell it apart from an only-copy 409 by that flag.
test('a refused label removal carries the server\'s changed flag, and only-copy refusals do not', async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({ ok: false, status: 409, json: async () => ({ error: 'This label changed on the server', changed: true }) });
    await assert.rejects(api.gtdUnclassify('m1', 'todo'), err => err.status === 409 && err.changed === true);

    globalThis.fetch = async () => ({ ok: false, status: 409, json: async () => ({ error: 'only copy', onlyCopy: true }) });
    await assert.rejects(api.gtdUnclassify('m1', 'todo'), err => err.status === 409 && !('changed' in err));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('gtdDelegate posts the message ids and the contact snapshot, or null for nobody', async () => {
  const originalFetch = globalThis.fetch;
  const sent = [];
  try {
    globalThis.fetch = async (url, init) => { sent.push([url, init.method, JSON.parse(init.body)]); return { ok: true, status: 200, json: async () => ({ results: [] }) }; };
    const contact = { id: '11111111-1111-4111-8111-111111111111', name: 'Casey Lee', email: 'casey@example.invalid' };
    await api.gtdDelegate(['a', 'b'], contact);
    await api.gtdDelegate(['a'], null);
    assert.deepEqual(sent, [
      ['/api/gtd/delegations', 'POST', { messageIds: ['a', 'b'], contact }],
      ['/api/gtd/delegations', 'POST', { messageIds: ['a'], contact: null }],
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('getContacts sends the source filter only when one is given', async () => {
  const originalFetch = globalThis.fetch;
  const urls = [];
  try {
    globalThis.fetch = async url => { urls.push(url); return { ok: true, status: 200, json: async () => ({ contacts: [] }) }; };
    await api.getContacts({ q: 'ca', limit: 30, offset: 0, source: 'carddav' });
    await api.getContacts({ limit: 30 });
    assert.deepEqual(urls, ['/api/contacts?q=ca&limit=30&offset=0&source=carddav', '/api/contacts?limit=30']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
