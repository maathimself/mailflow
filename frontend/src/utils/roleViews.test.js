import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isRoleView, roleViewShowsFolder, ROLE_VIEWS, ROLE_VIEW_LABELS } from './roleViews.js';

test('the views are Sent, Drafts and Archive, each with a label', () => {
  assert.deepEqual(ROLE_VIEWS, ['role:sent', 'role:drafts', 'role:archive']);
  for (const view of ROLE_VIEWS) assert.ok(ROLE_VIEW_LABELS[view]);
  assert.equal(isRoleView('role:sent'), true);
  assert.equal(isRoleView('INBOX'), false);
  assert.equal(isRoleView('Sent'), false, 'a real folder named Sent is not the view');
});

// #856: a change shows in the view when it is in a folder the view was listed from.
test('a change shows in the view only in the folders it was listed from', () => {
  const folders = [{ accountId: 'a', path: 'Sent' }, { accountId: 'b', path: 'Sent Items' }];
  assert.equal(roleViewShowsFolder(folders, 'a', 'Sent'), true);
  assert.equal(roleViewShowsFolder(folders, 'b', 'Sent Items'), true);
  assert.equal(roleViewShowsFolder(folders, 'b', 'Sent'), false, "another account's folder of that name");
  assert.equal(roleViewShowsFolder(folders, 'a', 'INBOX'), false);
});

test('before the list names its folders, any change may show', () => {
  assert.equal(roleViewShowsFolder(null, 'a', 'INBOX'), true);
});

// #856: what the list's actions (archive) take copies from.
test('the list folder: a path for an account or All Inboxes, a test in a view across accounts', async () => {
  const { listFolderScope } = await import('./roleViews.js');
  assert.equal(listFolderScope({ selectedAccountId: 'a', selectedFolder: 'Sent' }), 'Sent');
  assert.equal(listFolderScope({ selectedAccountId: null, selectedFolder: 'INBOX' }), 'INBOX');
  const inView = listFolderScope({ selectedAccountId: null, selectedFolder: 'role:sent', roleViewFolders: [{ accountId: 'a', path: 'Sent' }] });
  assert.equal(inView({ account_id: 'a', folder: 'Sent' }), true);
  assert.equal(inView({ account_id: 'a', folder: 'INBOX' }), false);
  assert.equal(inView({ account_id: 'b', folder: 'Sent' }), false, "another account's folder of that name");
  const unknown = listFolderScope({ selectedAccountId: null, selectedFolder: 'role:sent', roleViewFolders: null });
  assert.equal(unknown({ account_id: 'a', folder: 'Sent' }), false, 'nothing matches before the folders are known');
});
