import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { JSDOM } from 'jsdom';

// The store reaches i18n, which imports locale JSON (see markRead.test.js).
registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.json')) {
      return { format: 'module', shortCircuit: true, source: `export default ${readFileSync(new URL(url), 'utf8')}` };
    }
    return nextLoad(url, context);
  },
});

const dom = new JSDOM('<div id="root"></div>', { url: 'https://mail.example.invalid' });
Object.assign(globalThis, {
  window: dom.window,
  document: dom.window.document,
  localStorage: dom.window.localStorage,
  CustomEvent: dom.window.CustomEvent,
});

const MSG = { id: 'm1', account_id: 'acct', category: 'primary', is_read: false };
let marked = [];
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  if (u.includes('/mail/messages/bulk-read')) marked.push(...JSON.parse(opts.body).ids);
  return { ok: true, status: 200, json: async () => ({ ...MSG }) };
};

const { useStore } = await import('../store/index.js');
const { api } = await import('./api.js');
const { openMessageById } = await import('./openMessageById.js');

describe('openMessageById', () => {
  beforeEach((t) => {
    marked = [];
    useStore.setState({ selectedMessageId: null, threadMessages: {}, markReadBehavior: 'manual' });
    t.mock.method(api, 'resolveMessage', async () => ({ ...MSG }));
  });

  test('selects the message and keeps it available to the reading pane', async () => {
    await openMessageById('m1');
    assert.equal(useStore.getState().selectedMessageId, 'm1');
    assert.deepEqual(useStore.getState().threadMessages.__dl_m1, [MSG]);
    assert.deepEqual(marked, []);
  });

  test('closes what would cover the message', async () => {
    useStore.setState({ showContacts: true, mobileSidebarOpen: true });
    await openMessageById('m1');
    assert.equal(useStore.getState().showContacts, false);
    assert.equal(useStore.getState().mobileSidebarOpen, false);
  });

  test('says so when the message cannot be opened, and leaves the view alone', async (t) => {
    useStore.setState({ showContacts: true, notifications: [] });
    t.mock.method(api, 'resolveMessage', async () => { throw new Error('gone'); });
    t.mock.method(console, 'warn', () => {});
    await openMessageById('m1');
    assert.equal(useStore.getState().notifications[0].type, 'error');
    assert.equal(useStore.getState().showContacts, true);
  });

  test('marks it read unless the user marks read manually', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    useStore.setState({ markReadBehavior: 'immediate' });
    await openMessageById('m1');
    assert.deepEqual(marked, ['m1']);
  });
});
