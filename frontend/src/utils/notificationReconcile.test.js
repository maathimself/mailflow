// #865: the app asks its service worker to recheck new-mail notifications, once per burst.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { requestNotificationReconcile, RECONCILE_DELAY_MS } from './notificationReconcile.js';

function fakes(visibilityState = 'visible') {
  const posted = [];
  return {
    posted,
    nav: { serviceWorker: { controller: { postMessage: m => posted.push(m) } } },
    doc: { visibilityState },
  };
}
const wait = ms => new Promise(resolve => globalThis.setTimeout(resolve, ms));

test('a burst of asks sends one message to the worker', async () => {
  const { posted, nav, doc } = fakes();
  for (let i = 0; i < 5; i++) assert.equal(requestNotificationReconcile({ nav, doc }), true);
  assert.deepEqual(posted, [], 'not at once');
  await wait(RECONCILE_DELAY_MS + 50);
  assert.deepEqual(posted, [{ type: 'mailflow_reconcile_notifications' }]);
});

test('a hidden page does not ask', async () => {
  const { posted, nav, doc } = fakes('hidden');
  requestNotificationReconcile({ nav, doc });
  await wait(RECONCILE_DELAY_MS + 50);
  assert.deepEqual(posted, []);
});

test('without a service worker there is nothing to ask', () => {
  assert.equal(requestNotificationReconcile({ nav: {}, doc: { visibilityState: 'visible' } }), false);
  assert.equal(requestNotificationReconcile({ nav: undefined }), false);
});
