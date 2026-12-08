// #856: Sent, Drafts or Archive across accounts is chosen from the All Inboxes row, which only shows
// with two or more accounts. A view saved before dropping to one account goes back to the inbox.
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
registerHooks({ load(url, context, nextLoad) {
  return url.endsWith('.json') ? { format: 'module', source: `export default ${readFileSync(new URL(url), 'utf8')}`, shortCircuit: true } : nextLoad(url, context);
} });
const mem = new Map();
globalThis.localStorage = {
  getItem: k => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => mem.set(k, String(v)),
  removeItem: k => mem.delete(k),
};
globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}) });
const { useStore } = await import('./index.js');

const account = id => ({ id, enabled: true, email_address: `${id}@example.com` });

beforeEach(() => {
  mem.clear();
  useStore.setState({ selectedAccountId: null, selectedFolder: 'role:sent', accounts: [], folders: {} });
});

test('with two accounts the view stays', () => {
  useStore.getState().setAccounts([account('a'), account('b')]);
  assert.equal(useStore.getState().selectedFolder, 'role:sent');
});

test('with one account left it goes back to the inbox, and stays there after a reload', () => {
  useStore.getState().setAccounts([account('a'), { ...account('b'), enabled: false }]);
  assert.equal(useStore.getState().selectedFolder, 'INBOX');
  assert.equal(useStore.getState().selectedAccountId, null);
  assert.equal(localStorage.getItem('mailflow_selected_folder'), 'INBOX');
});

test("an account's own folder is left alone", () => {
  useStore.setState({ selectedAccountId: 'a', selectedFolder: 'Sent' });
  useStore.getState().setAccounts([account('a')]);
  assert.equal(useStore.getState().selectedFolder, 'Sent');
});
