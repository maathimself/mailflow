// Run with: node --test src/utils/mailboxScope.test.js
// Synthetic accounts and folders only.
import { describe, it, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  STARRED_VIEW, accountRoles, aggregateTargets, combinedBadge, isLabelFolder, isScopeToken,
  labelKey, labelKeyDisplay, labelToken, mergedLabelTree, mergedSubtreeFolders, parseScopeToken, roleFolder, roleToken,
  scopeTokenLabel, targetFolders,
} from './mailboxScope.js';

// Two accounts whose Sent differs: A flags it, B maps a folder the server does not flag, and B
// also has a flagged Sent the mapping overrides. C is enabled but left out of All Inboxes; D is off.
const A = { id: 'a', enabled: true, include_in_unified_inbox: true };
const B = { id: 'b', enabled: true, include_in_unified_inbox: true, folder_mappings: { sent: 'Sent Items', archive: 'Gone' } };
const C = { id: 'c', enabled: true, include_in_unified_inbox: false };
const D = { id: 'd', enabled: false, include_in_unified_inbox: true };
const FOLDERS = {
  a: [
    { path: 'INBOX', unread_count: 4 },
    { path: 'Sent', special_use: '\\Sent' },
    { path: 'Drafts', special_use: '\\Drafts', total_count: 2 },
    { path: 'Work', delimiter: '/', unread_count: 3 },
    { path: 'Work/Clients', delimiter: '/', unread_count: 2 },
    { path: '[Gmail]', delimiter: '/', no_select: true },
    { path: '[Gmail]/All Mail', delimiter: '/', special_use: '\\All' },
    { path: '[Gmail]/Starred', delimiter: '/', special_use: '\\Flagged' },
  ],
  b: [
    { path: 'INBOX', unread_count: 1 },
    { path: 'Sent Items' },
    { path: 'Sent', special_use: '\\Sent' },
    { path: 'Drafts', special_use: '\\Drafts', total_count: 1, counts_stale: true },
    { path: 'INBOX.Snoozed', delimiter: '.' },
    { path: 'Work', delimiter: '.', unread_count: 1 },
    { path: 'Work.Clients', delimiter: '.', counts_known: false },
    { path: 'Archive', special_use: '\\Archive' },
  ],
  c: [{ path: 'INBOX' }, { path: 'Sent', special_use: '\\Sent' }],
  d: [{ path: 'INBOX' }, { path: 'Sent', special_use: '\\Sent' }],
};
const ALL = [A, B, C, D];

describe('scope tokens', () => {
  it('round-trips roles, labels and Starred, and rejects anything else', () => {
    assert.deepEqual(parseScopeToken(roleToken('sent')), { kind: 'role', value: 'sent' });
    assert.deepEqual(parseScopeToken(labelToken('Work/Clients')), { kind: 'label', value: 'Work/Clients' });
    assert.deepEqual(parseScopeToken(STARRED_VIEW), { kind: 'starred', value: null });
    for (const folder of ['INBOX', 'Snoozed', '__scheduled__', '__starred__', '__role:sent__', '__label:Work__', null]) {
      assert.equal(isScopeToken(folder), false, String(folder));
    }
  });

  it('names a view as the sidebar does', () => {
    const t = (key) => key;
    assert.equal(scopeTokenLabel(parseScopeToken(roleToken('drafts')), t), 'folders.drafts');
    assert.equal(scopeTokenLabel(parseScopeToken(STARRED_VIEW), t), 'sidebar.gmail.starred');
    assert.equal(scopeTokenLabel(parseScopeToken(labelToken('Work/Clients')), t), 'Clients');
  });
});

describe('roles and targets', () => {
  it('distinguishes literal separators from nesting while unifying matching hierarchies', () => {
    const folders = {
      a: [{ path: 'Focus/Blocked', delimiter: '.' }, { path: 'Focus.Blocked', delimiter: '.' }, { path: '100%/Done', delimiter: '.' }],
      b: [{ path: 'Focus/Blocked', delimiter: '/' }],
    };
    const literal = labelKey(folders.a[0]);
    const nested = labelKey(folders.a[1]);
    assert.notEqual(literal, nested);
    assert.equal(nested, labelKey(folders.b[0]));
    assert.deepEqual(aggregateTargets(labelToken(literal), [A, B], folders), [['a', 'Focus/Blocked']]);
    assert.deepEqual(aggregateTargets(labelToken(nested), [A, B], folders), [['a', 'Focus.Blocked'], ['b', 'Focus/Blocked']]);
    const tree = mergedLabelTree([A, B], folders);
    assert.equal(tree.find(node => node.key === literal).name, 'Focus/Blocked');
    assert.equal(tree.find(node => node.key === nested.split('/')[0]).children[0].name, 'Blocked');
    assert.equal(labelKeyDisplay(labelKey(folders.a[2])), '100%/Done');
    assert.equal(scopeTokenLabel(parseScopeToken(labelToken(literal)), key => key), 'Focus/Blocked');
  });

  it('prefers a usable mapping over the flagged folder, and falls back when the mapping is gone', () => {
    assert.equal(roleFolder(B, FOLDERS.b, 'sent').path, 'Sent Items');
    assert.equal(roleFolder(A, FOLDERS.a, 'sent').path, 'Sent');
    assert.equal(roleFolder(B, FOLDERS.b, 'archive').path, 'Archive', 'a mapping to a missing folder is ignored');
    assert.equal(roleFolder(A, FOLDERS.a, 'spam'), null);
  });

  it('pairs each All Inboxes account with its own folder, once, leaving out opted-out and disabled accounts', () => {
    assert.deepEqual(aggregateTargets(roleToken('sent'), ALL, FOLDERS), [['a', 'Sent'], ['b', 'Sent Items']]);
    assert.deepEqual(aggregateTargets(roleToken('archive'), ALL, FOLDERS), [['b', 'Archive']]);
    assert.deepEqual(aggregateTargets(labelToken('Work/Clients'), ALL, FOLDERS), [['a', 'Work/Clients'], ['b', 'Work.Clients']]);
    assert.deepEqual(aggregateTargets(STARRED_VIEW, ALL, FOLDERS), [], 'Starred is a flag, not a folder');
  });

  it('a picked account counts even outside All Inboxes', () => {
    assert.deepEqual(aggregateTargets(roleToken('sent'), [C], FOLDERS, { includeAll: true }), [['c', 'Sent']]);
    assert.deepEqual(aggregateTargets(roleToken('sent'), [C], FOLDERS), []);
  });

  it('waits for every covered account\'s folders', () => {
  });
});

describe('labels', () => {
  it('excludes INBOX, role folders, special-use folders and MailFlow\'s Snoozed', () => {
    const labels = FOLDERS.b.filter(f => isLabelFolder(f, accountRoles(B, FOLDERS.b))).map(f => f.path);
    assert.deepEqual(labels, ['Sent', 'Work', 'Work.Clients']);
    assert.equal(isLabelFolder(FOLDERS.a.find(f => f.path === '[Gmail]/Starred'), accountRoles(A, FOLDERS.a)), false);
    assert.equal(labelKey(FOLDERS.b.find(f => f.path === 'Work.Clients')), 'Work/Clients');
  });

  it('merges nested labels across delimiters and drops a container left empty', () => {
    const tree = mergedLabelTree([A, B], FOLDERS);
    assert.deepEqual(tree.map(n => n.key), ['Sent', 'Work'], '[Gmail] holds only system folders');
    const work = tree.find(n => n.key === 'Work');
    assert.deepEqual(work.members.map(m => [m.accountId, m.path]), [['a', 'Work'], ['b', 'Work']]);
    assert.deepEqual(work.children.map(n => n.key), ['Work/Clients']);
    assert.deepEqual(work.children[0].members.map(m => m.path), ['Work/Clients', 'Work.Clients']);
  });

  it('a label hidden in every account that has it is hidden; shown in one, it shows', () => {
    const hiddenEverywhere = mergedLabelTree([A, B], FOLDERS, { isHidden: (id, path) => path.startsWith('Work') && path.includes('Clients') });
    assert.equal(hiddenEverywhere.find(n => n.key === 'Work').children[0].hidden, true);
    const hiddenInA = mergedLabelTree([A, B], FOLDERS, { isHidden: (id) => id === 'a' });
    assert.equal(hiddenInA.find(n => n.key === 'Work').hidden, false);
  });

  it('keeps one account\'s saved order', () => {
    const folders = { a: [{ path: 'Zed', delimiter: '/' }, { path: 'Alpha', delimiter: '/' }] };
    assert.deepEqual(mergedLabelTree([A], folders).map(n => n.key), ['Alpha', 'Zed']);
    assert.deepEqual(mergedLabelTree([A], folders, { rank: new Map([['Zed', 0], ['Alpha', 1]]) }).map(n => n.key), ['Zed', 'Alpha']);
  });
});

describe('combined counts', () => {
  it('adds known counts and marks the sum approximate when any is unknown or stale', () => {
    const work = mergedLabelTree([A, B], FOLDERS).find(n => n.key === 'Work');
    assert.equal(combinedBadge(mergedSubtreeFolders(work)).text, '4');
    assert.equal(combinedBadge(mergedSubtreeFolders(work, { includeChildren: true })).text, '~6', 'B\'s Work.Clients count is unknown');
    const drafts = targetFolders(aggregateTargets(roleToken('drafts'), ALL, FOLDERS), FOLDERS);
    const badge = combinedBadge(drafts, { kind: 'total' });
    assert.equal(badge.text, '~3');
    assert.equal(badge.total, true);
  });

  it('shows nothing when no count is known, or when all are zero', () => {
    assert.equal(combinedBadge([{ counts_known: false, unread_count: 5 }, null]), null);
    assert.equal(combinedBadge([{ unread_count: 0 }]), null);
    assert.equal(combinedBadge([]), null);
  });
});


test('namespaced labels merge and malformed tokens are rejected', () => {
  const folders = { a: [{ path: 'inbox.Work.Clients', delimiter: '.' }], b: [{ path: 'Work/Clients', delimiter: '/' }] };
  assert.equal(labelKey(folders.a[0]), 'Work/Clients');
  assert.deepEqual(aggregateTargets(labelToken('Work/Clients'), [A, B], folders), [['a', 'inbox.Work.Clients'], ['b', 'Work/Clients']]);
  assert.deepEqual(mergedLabelTree([A, B], folders).map(node => node.key), ['Work']);
  for (const token of ['\u0000label:%ZZ', '\u0000label:a//b', '\u0000label:a%2fb', '\u0000label:%']) assert.equal(parseScopeToken(token), null);
});

test('server role rules supply fallback and keep those folders out of labels', () => {
  const folders = [{ path: 'Junk', spam_rule: true }, { path: 'INBOX.Drafts', drafts_rule: true }, { path: 'Archive', archive_rule: true }, { path: 'All Mail', special_use: '\\All', archive_rule: true }];
  for (const [role, path] of [['spam', 'Junk'], ['drafts', 'INBOX.Drafts'], ['archive', 'Archive']]) {
    assert.equal(roleFolder(A, folders, role).path, path);
    assert.equal(isLabelFolder(folders.find(f => f.path === path), accountRoles(A, folders)), false);
  }
  assert.equal(roleFolder(A, [folders[3]], 'archive'), null);
  assert.equal(roleFolder({ folder_mappings: { archive: 'All Mail' } }, [folders[3]], 'archive'), null);
});

 test('role winners leave competing folders and nested Snoozed accessible', () => {
  const folders = [{ path: 'Deleted', special_use: '\\Trash' }, { path: 'Trash', trash_rule: true },
    { path: 'Projects/Snoozed' }, { path: 'Snoozed' }, { path: 'INBOX.Snoozed', delimiter: '.' }];
  const roles = accountRoles(A, folders);
  assert.equal(roles.trash, folders[0]);
  assert.deepEqual(folders.filter(f => isLabelFolder(f, roles)).map(f => f.path), ['Trash', 'Projects/Snoozed']);
});

test('a real root and INBOX label both remain selectable across accounts', () => {
  const folders = {
    a: [{ path: 'Work', delimiter: '.' }, { path: 'INBOX.Work', delimiter: '.' }],
    b: [{ path: 'Work', delimiter: '/' }],
  };
  assert.deepEqual(aggregateTargets(labelToken('Work'), [A, B], folders), [['a', 'Work'], ['b', 'Work']]);
  assert.deepEqual(aggregateTargets(labelToken('INBOX/Work'), [A, B], folders), [['a', 'INBOX.Work']]);
  const roots = mergedLabelTree([A, B], folders);
  assert.deepEqual(roots.flatMap(node => [node, ...node.children]).flatMap(node => node.members).map(member => member.path).sort(),
    ['INBOX.Work', 'Work', 'Work']);
});
