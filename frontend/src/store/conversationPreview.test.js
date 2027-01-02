import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';

registerHooks({
  load(url, context, nextLoad) {
    return url.endsWith('.json')
      ? { format: 'module', source: `export default ${readFileSync(new URL(url), 'utf8')}`, shortCircuit: true }
      : nextLoad(url, context);
  },
});
globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };

const { useStore } = await import('./index.js');
globalThis.window = new EventTarget();

test('showConversation selects the message and records its thread', () => {
  useStore.setState({ selectedMessageId: null, conversationPreview: null });
  useStore.getState().showConversation({ id: 'm1', thread_key: 't1', thread_id: 'legacy' });
  assert.equal(useStore.getState().selectedMessageId, 'm1');
  assert.deepEqual(useStore.getState().conversationPreview, { messageId: 'm1', threadId: 't1' });

  // Fall back to thread_id when a row predates the thread_key projection.
  useStore.getState().showConversation({ id: 'm2', thread_id: 't2' });
  assert.deepEqual(useStore.getState().conversationPreview, { messageId: 'm2', threadId: 't2' });

  // A row with no thread cannot open a conversation preview.
  useStore.getState().showConversation({ id: 'm3' });
  assert.deepEqual(useStore.getState().conversationPreview, { messageId: 'm2', threadId: 't2' });
});

test('normal selection, search changes, and folder navigation clear the preview', () => {
  useStore.getState().showConversation({ id: 'm1', thread_key: 't1' });
  useStore.getState().setSelectedMessage('m2');
  assert.equal(useStore.getState().conversationPreview, null);

  useStore.getState().showConversation({ id: 'm1', thread_key: 't1' });
  useStore.getState().setSearchQuery('invoice');
  assert.equal(useStore.getState().conversationPreview, null);

  useStore.getState().showConversation({ id: 'm1', thread_key: 't1' });
  useStore.getState().setSelectedAccount('acct-1', 'INBOX');
  assert.equal(useStore.getState().conversationPreview, null);
});
