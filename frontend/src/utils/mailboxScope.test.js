// Run with: node --test src/utils/mailboxScope.test.js
// Synthetic accounts and folders only.
import { describe, it, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  STARRED_VIEW, accountRoles, aggregateFoldersPending, aggregateTargets, combinedBadge, isLabelFolder, isScopeToken,
  labelKey, labelKeyDisplay, labelTargetsReplaced, labelToken, mergedLabelTree, parseScopeToken, roleFolder, roleToken,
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
    for (const token of ['\u0000label:%ZZ', '\u0000label:a//b', '\u0000label:a%2fb', '\u0000label:%']) {
      assert.equal(parseScopeToken(token), null, JSON.stringify(token));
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

  it('resolves a role by usable mapping, then flag, then the server\'s rule, and never picks All Mail as Archive itself', () => {
    assert.equal(roleFolder(B, FOLDERS.b, 'sent').path, 'Sent Items', 'a usable mapping beats the flagged folder');
    assert.equal(roleFolder(A, FOLDERS.a, 'sent').path, 'Sent');
    assert.equal(roleFolder(B, FOLDERS.b, 'archive').path, 'Archive', 'a mapping to a missing folder is ignored');
    assert.equal(roleFolder(A, FOLDERS.a, 'spam'), null);
    const ruled = [{ path: 'Junk', spam_rule: true }, { path: 'INBOX.Drafts', drafts_rule: true }, { path: 'Archive', archive_rule: true }];
    for (const [role, path] of [['spam', 'Junk'], ['drafts', 'INBOX.Drafts'], ['archive', 'Archive']]) {
      assert.equal(roleFolder(A, ruled, role).path, path, `${role} falls back to the server's rule`);
    }
    // The server sets archive_rule on names containing "archive", so an All Mail folder can carry it.
    const allMail = [{ path: 'All Mail Archive', special_use: '\\All', archive_rule: true }];
    assert.equal(roleFolder(A, allMail, 'archive'), null);
    // An explicit, usable mapping is the user's own choice, even to All Mail; only the fallbacks skip it.
    assert.equal(roleFolder({ folder_mappings: { archive: 'All Mail Archive' } }, allMail, 'archive').path, 'All Mail Archive');
    assert.equal(roleFolder({ folder_mappings: { archive: 'Container' } }, [{ path: 'Container', no_select: true }], 'archive'), null, 'a mapping to a \\Noselect folder is rejected');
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
});

describe('labels', () => {
  it('detects replacement of a known account target, not additions or removals', () => {
    const before = [['a', 'INBOX.Work'], ['b', 'Work']];
    assert.equal(labelTargetsReplaced(before, [['a', 'Work'], ['b', 'Work']]), true);
    assert.equal(labelTargetsReplaced(before, [['b', 'Work']]), false);
    assert.equal(labelTargetsReplaced([['b', 'Work']], before), false);
    assert.equal(labelTargetsReplaced(before, before), false);
  });
  it('keeps INBOX, role winners, special-use folders and MailFlow\'s Snoozed out of labels', () => {
    const labels = FOLDERS.b.filter(f => isLabelFolder(f, accountRoles(B, FOLDERS.b))).map(f => f.path);
    assert.deepEqual(labels, ['Sent', 'Work', 'Work.Clients']);
    assert.equal(isLabelFolder(FOLDERS.a.find(f => f.path === '[Gmail]/Starred'), accountRoles(A, FOLDERS.a)), false);
    assert.equal(labelKey(FOLDERS.b.find(f => f.path === 'Work.Clients')), 'Work/Clients');

    const ruled = [{ path: 'Junk', spam_rule: true }, { path: 'INBOX.Drafts', drafts_rule: true }, { path: 'Archive', archive_rule: true }];
    const ruledRoles = accountRoles(A, ruled);
    assert.deepEqual(ruled.filter(f => isLabelFolder(f, ruledRoles)), [], 'folders that win a role by rule are not labels');

    // The special-use folder wins Trash; the name-matched folder remains a label.
    const competing = [{ path: 'Deleted', special_use: '\\Trash' }, { path: 'Trash', trash_rule: true },
      { path: 'Projects/Snoozed' }, { path: 'Snoozed' }, { path: 'INBOX.Snoozed', delimiter: '.' }];
    const roles = accountRoles(A, competing);
    assert.equal(roles.trash, competing[0]);
    assert.deepEqual(competing.filter(f => isLabelFolder(f, roles)).map(f => f.path), ['Trash', 'Projects/Snoozed']);
  });

  it('keeps rule candidates as labels when configured folders win their roles', () => {
    const account = { ...A, folder_mappings: { trash: 'Bin', spam: 'Bulk', drafts: 'Writing' } };
    const folders = [
      { path: 'Bin' }, { path: 'Bulk' }, { path: 'Writing' },
      { path: 'Trash', trash_rule: true }, { path: 'Junk', spam_rule: true },
      { path: 'Drafts', drafts_rule: true }, { path: 'Spam recipes', spam_rule: true },
    ];
    const roles = accountRoles(account, folders);
    assert.deepEqual(['trash', 'spam', 'drafts'].map(role => roles[role].path), ['Bin', 'Bulk', 'Writing']);
    assert.deepEqual(folders.filter(f => isLabelFolder(f, roles)).map(f => f.path), ['Trash', 'Junk', 'Drafts', 'Spam recipes']);
    assert.deepEqual(mergedLabelTree([account], { a: folders }).map(node => node.key), ['Drafts', 'Junk', 'Spam%20recipes', 'Trash']);
    const flagged = [{ path: 'Spam', special_use: '\\Junk' }, { path: 'Bulk Orders', spam_rule: true }];
    assert.equal(accountRoles(A, flagged).spam, flagged[0]);
    assert.deepEqual(flagged.filter(f => isLabelFolder(f, accountRoles(A, flagged))).map(f => f.path), ['Bulk Orders']);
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

  it('lists a \\Noselect folder as a container, not a member, and a path-implied parent as neither', () => {
    const folders = { a: [
      { path: 'Clients', delimiter: '/', no_select: true }, { path: 'Clients/Acme', delimiter: '/' },
      { path: 'Implied/Child', delimiter: '/' },
    ] };
    const tree = mergedLabelTree([A], folders);
    const clients = tree.find(n => n.key === 'Clients');
    assert.deepEqual(clients.members, [], 'it has no mail to open or count');
    assert.deepEqual(clients.containers.map(c => [c.accountId, c.path]), [['a', 'Clients']]);
    assert.deepEqual(clients.children.map(n => n.key), ['Clients/Acme']);
    assert.deepEqual(tree.find(n => n.key === 'Implied').containers, [], 'a parent known only from a path is no folder');
  });
});

describe('combined counts', () => {
  it('adds known counts and marks the sum approximate when any is unknown or stale', () => {
    const work = mergedLabelTree([A, B], FOLDERS).find(n => n.key === 'Work');
    assert.equal(combinedBadge(work.members.map(m => m.folder)).text, '4', 'only Work\'s own folders, not its children');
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

test('an INBOX-prefixed label merges with its plain name, and a real root and INBOX label both stay selectable', () => {
  const namespaced = { a: [{ path: 'inbox.Work.Clients', delimiter: '.' }], b: [{ path: 'Work/Clients', delimiter: '/' }] };
  assert.equal(labelKey(namespaced.a[0]), 'Work/Clients');
  assert.deepEqual(aggregateTargets(labelToken('Work/Clients'), [A, B], namespaced), [['a', 'inbox.Work.Clients'], ['b', 'Work/Clients']]);
  assert.deepEqual(mergedLabelTree([A, B], namespaced).map(node => node.key), ['Work']);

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

test('aggregate folder readiness only waits for covered unsettled accounts', () => {
  assert.equal(aggregateFoldersPending(roleToken('sent'), ALL, {}, {}), true);
  assert.equal(aggregateFoldersPending(labelToken('Work'), ALL, { a: [] }, { b: 'failed' }), false);
  assert.equal(aggregateFoldersPending(roleToken('sent'), ALL, { a: [], b: [] }, {}), false);
  assert.equal(aggregateFoldersPending(STARRED_VIEW, ALL, {}, {}), false);
  assert.equal(aggregateFoldersPending('INBOX', ALL, {}, {}), false);
  assert.equal(aggregateFoldersPending(roleToken('sent'), [C, D], {}, {}), false);
});

test('colliding namespaces retain descendants and leaf collisions in both scopes', () => {
  const folders = { a: ['Work', 'INBOX.Work', 'INBOX.Work.Clients', 'Work.Leaf', 'INBOX.Work.Leaf'].map(path => ({ path, delimiter: '.' })), b: [] };
  for (const accounts of [[A], [A, B]]) {
    const tree = mergedLabelTree(accounts, folders);
    const inbox = tree.find(n => n.key === 'INBOX');
    const work = inbox.children.find(n => n.key === 'INBOX/Work');
    assert.deepEqual(work.children.map(n => n.key), ['INBOX/Work/Clients', 'INBOX/Work/Leaf']);
    assert.deepEqual(aggregateTargets(labelToken('INBOX/Work/Clients'), accounts, folders), [['a', 'INBOX.Work.Clients']]);
  }
  const implied = { a: ['INBOX.Work', 'INBOX.Work.Clients', 'Work.Clients'].map(path => ({ path, delimiter: '.' })) };
  const inboxWork = mergedLabelTree([A], implied).find(n => n.key === 'INBOX').children[0];
  assert.equal(inboxWork.members[0].path, 'INBOX.Work');
  assert.equal(inboxWork.children[0].members[0].path, 'INBOX.Work.Clients');
  const leafOnly = { a: ['Work.Leaf', 'INBOX.Work.Leaf'].map(path => ({ path, delimiter: '.' })) };
  assert.deepEqual(aggregateTargets(labelToken('INBOX/Work/Leaf'), [A], leafOnly), [['a', 'INBOX.Work.Leaf']]);
});
