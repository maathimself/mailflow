// The composer open when the screen locks (GHSA-9gm3-4jrr-28mw): its state goes to the server
// and the page keeps only a token, so a page shown a forged unlock answer has nothing to show.
import { afterEach, beforeEach, test } from 'node:test';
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
// A stand-in server: stores what PUT sends; GET answers per `server.read`.
const server = { stash: new Map(), put: 'ok', read: 'ok', calls: [] };
globalThis.fetch = async (url, opts = {}) => {
  const method = opts.method || 'GET';
  server.calls.push(`${method} ${url}`);
  const json = (status, body) => ({ ok: status < 300, status, json: async () => body });
  if (method === 'PUT' && url.endsWith('/auth/compose-stash')) {
    if (server.put === 'fail') return json(500, { error: 'boom' });
    if (server.put === 'tooLarge') return json(413, { error: 'Too large' });
    const { token, data } = JSON.parse(opts.body);
    server.stash.set(token, data);
    return json(200, { ok: true });
  }
  const m = url.match(/\/auth\/compose-stash\/([^/?]+)$/);
  if (method === 'GET' && m) {
    if (server.read === 'locked') return json(423, { error: 'Locked', locked: true });
    if (server.read === 'fail') return json(500, { error: 'boom' });
    if (server.read === 'gone') return json(404, { error: 'Not found' });
    const token = decodeURIComponent(m[1]);
    if (!server.stash.has(token)) return json(404, { error: 'Not found' });
    const data = server.stash.get(token);
    server.stash.delete(token);
    return json(200, { data });
  }
  return json(200, {});
};

const { useStore } = await import('./index.js');
globalThis.window = new EventTarget();
const settle = () => new Promise(r => globalThis.setImmediate(r)); // not setTimeout, which one test mocks
const DRAFT = { subject: 'Board notes', body: '<p>secret draft</p>', attachments: [{ filename: 'plan.pdf', data: 'JVBERi0x' }] };

function openComposer(data = DRAFT) {
  useStore.getState().openCompose(data);
  return useStore.getState().composeSession;
}
// Nothing in the page's state may still hold the draft's text.
const pageHolds = text => JSON.stringify(useStore.getState(), (k, v) => (typeof v === 'function' ? undefined : v)).includes(text);

beforeEach(() => {
  Object.assign(server, { put: 'ok', read: 'ok', calls: [] });
  server.stash.clear();
  useStore.getState().setUser({ id: 'u1' });
  useStore.setState({ isLocked: false, lockCompose: null, composing: false, composeData: null, notifications: [] });
});
afterEach(() => { mem.clear(); });

test('locking with the composer open hands its state to the server and keeps none of it', async () => {
  openComposer();
  useStore.getState().setLocked(true);
  await settle();
  const { lockCompose, composeData } = useStore.getState();
  assert.equal(composeData, null);
  assert.equal(lockCompose.data, undefined, 'the page copy is dropped once stored');
  assert.deepEqual(server.stash.get(lockCompose.token), DRAFT);
  assert.equal(pageHolds('secret draft'), false);
});

test('a forged unlock answer gets nothing back: the server still refuses, so it stays locked', async () => {
  openComposer();
  useStore.getState().setLocked(true);
  await settle();
  server.read = 'locked';
  let relocked = 0;
  window.addEventListener('mailflow:locked', () => { relocked++; }, { once: true });
  assert.equal(await useStore.getState().restoreLockedCompose(), 'locked');
  assert.equal(relocked, 1, 'the 423 raises the lock again');
  assert.equal(useStore.getState().composeData, null);
  assert.equal(pageHolds('secret draft'), false);
  assert.ok(useStore.getState().lockCompose, 'kept for the genuine unlock');
});

test('a genuine unlock brings the composer back as it was', async () => {
  const session = openComposer();
  useStore.getState().setLocked(true);
  await settle();
  assert.equal(await useStore.getState().restoreLockedCompose(), 'restored');
  const s = useStore.getState();
  assert.deepEqual(s.composeData, DRAFT);
  assert.equal(s.composing, true);
  assert.equal(s.composeSession, session);
  assert.equal(s.lockCompose, null);
  assert.equal(server.stash.size, 0, 'read once');
});

test('if the upload is refused, the composer comes back from the page copy: nothing written is lost', async () => {
  server.put = 'tooLarge';
  openComposer();
  useStore.getState().setLocked(true);
  await settle();
  assert.deepEqual(useStore.getState().lockCompose.data, DRAFT);
  assert.equal(await useStore.getState().restoreLockedCompose(), 'restored');
  assert.deepEqual(useStore.getState().composeData, DRAFT);
});

test('even with the page copy, unlocking asks the server first: a forged unlock answer stays locked', async () => {
  server.put = 'tooLarge';
  openComposer();
  useStore.getState().setLocked(true);
  await settle();
  server.read = 'locked';
  assert.equal(await useStore.getState().restoreLockedCompose(), 'locked');
  assert.equal(useStore.getState().composeData, null);
  assert.ok(server.calls.some(c => c.startsWith('GET')), 'the lock-gated request was made');
});

test('an upload that fails is tried again while locked, and the page copy then goes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  server.put = 'fail';
  openComposer();
  useStore.getState().setLocked(true);
  await settle();
  assert.deepEqual(useStore.getState().lockCompose.data, DRAFT);
  server.put = 'ok';
  t.mock.timers.tick(2000);
  t.mock.timers.reset();
  await settle();
  assert.equal(useStore.getState().lockCompose.data, undefined);
  assert.equal(pageHolds('secret draft'), false);
  assert.deepEqual(server.stash.get(useStore.getState().lockCompose.token), DRAFT);
});

test('when the server cannot be reached on unlock, it stays locked and keeps the token for the next try', async () => {
  openComposer();
  useStore.getState().setLocked(true);
  await settle();
  server.read = 'fail';
  const token = useStore.getState().lockCompose.token;
  assert.equal(await useStore.getState().restoreLockedCompose(), 'retry');
  assert.equal(useStore.getState().lockCompose.token, token);
  server.read = 'ok';
  assert.equal(await useStore.getState().restoreLockedCompose(), 'restored');
  assert.deepEqual(useStore.getState().composeData, DRAFT);
});

test('a draft save answering during the unlock request is not lost, nor is the composer', async () => {
  const session = openComposer();
  useStore.getState().setLocked(true);
  await settle();
  const restoring = useStore.getState().restoreLockedCompose();
  useStore.getState().updateComposePersistedKey(session, 'pk-3', { draftUid: 43 });
  assert.equal(await restoring, 'restored');
  assert.deepEqual(useStore.getState().composeData, { ...DRAFT, persistedKey: 'pk-3', draftUid: 43 });
  assert.equal(useStore.getState().lockCompose, null);
});

test('a send that finishes while locked closes the composer for good', async () => {
  openComposer();
  useStore.getState().setLocked(true);
  await settle();
  useStore.getState().closeCompose();
  assert.equal(await useStore.getState().restoreLockedCompose(), 'none');
  assert.equal(useStore.getState().composing, false);
});

test('a draft save answering while locked moves only the draft pointer, applied on return', async () => {
  const session = openComposer();
  useStore.getState().setLocked(true);
  await settle();
  useStore.getState().updateComposePersistedKey(session, 'pk-2', { draftUid: 42, draftFolder: 'Drafts' });
  assert.equal(useStore.getState().composeData, null);
  await useStore.getState().restoreLockedCompose();
  assert.deepEqual(useStore.getState().composeData, { ...DRAFT, persistedKey: 'pk-2', draftUid: 42, draftFolder: 'Drafts' });
});

test('a repeated lock (a 423 while locked) does not put the composer away twice', async () => {
  openComposer();
  useStore.getState().setLocked(true);
  await settle();
  const first = useStore.getState().lockCompose.token;
  useStore.getState().setLocked(true);
  await settle();
  assert.equal(useStore.getState().lockCompose.token, first);
  assert.equal(server.calls.filter(c => c.startsWith('PUT')).length, 1);
});

test('when the server has no copy and the page none either, the composer stays closed with a notice', async () => {
  openComposer();
  useStore.getState().setLocked(true);
  await settle();
  server.read = 'gone';
  assert.equal(await useStore.getState().restoreLockedCompose(), 'failed');
  const s = useStore.getState();
  assert.equal(s.composing, false);
  assert.equal(s.lockCompose, null);
  assert.equal(s.notifications[0]?.type, 'error');
});

test('no composer open: locking stores nothing and unlocking has nothing to fetch', async () => {
  useStore.getState().setLocked(true);
  await settle();
  assert.equal(useStore.getState().lockCompose, null);
  assert.equal(await useStore.getState().restoreLockedCompose(), 'none');
  assert.equal(server.calls.length, 0);
});

test('signing in as someone else drops the kept composer', async () => {
  openComposer();
  useStore.getState().setLocked(true);
  await settle();
  useStore.getState().setUser({ id: 'u2' });
  assert.equal(useStore.getState().lockCompose, null);
});
