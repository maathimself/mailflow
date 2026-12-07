import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { matchesPaletteQuery, paletteFolders } from './paletteFolders.js';

// #842: the docs promise folders in the command palette; it listed none.
const t = key => ({ 'folders.sent': 'Sent', 'folders.trash': 'Trash' }[key] || key);
const work = { id: 1, name: 'Work', folder_mappings: {} };
const home = { id: 2, name: 'Home', folder_mappings: {} };
const folders = {
  1: [
    { path: 'INBOX', name: 'INBOX' },
    { path: 'Sent Items', name: 'Sent Items', special_use: '\\Sent' },
    { path: 'Projects', name: 'Projects', no_select: true },
    { path: 'Projects/Client', name: 'Projects/Client', delimiter: '/' },
  ],
  2: [
    { path: 'INBOX.Archive.2025', name: '2025', delimiter: '.' },
    { path: 'Q1/Q2', name: 'Q1/Q2', delimiter: '.' },
  ],
};

describe('paletteFolders', () => {
  it('lists every account\'s folders that hold mail, named as the sidebar names them', () => {
    const list = paletteFolders([work, home], folders, t);
    assert.deepEqual(list.map(f => [f.accountId, f.path, f.name, f.where, f.account]), [
      [1, 'INBOX', 'INBOX', '', 'Work'],
      [1, 'Sent Items', 'Sent', '', 'Work'],
      [1, 'Projects/Client', 'Client', 'Projects', 'Work'],
      [2, 'INBOX.Archive.2025', '2025', 'INBOX/Archive', 'Home'],
      // A "/" inside a name on a "." server is part of the name, not a parent.
      [2, 'Q1/Q2', 'Q1/Q2', '', 'Home'],
    ]);
  });

  it('leaves the account name out with one account, and skips an account whose folders are not loaded', () => {
    const list = paletteFolders([work, { id: 3, name: 'X' }], { 1: folders[1] }, t);
    assert.ok(list.every(f => f.accountId === 1));
    const single = paletteFolders([work], folders, t);
    assert.ok(single.every(f => f.account === ''));
  });
});

describe('matchesPaletteQuery', () => {
  const [, sent, client, archived] = paletteFolders([work, home], folders, t);
  it('matches the shown name, the server name and the path', () => {
    assert.ok(matchesPaletteQuery(sent.search, 'sent'));
    assert.ok(matchesPaletteQuery(sent.search, 'items'));
    assert.ok(matchesPaletteQuery(client.search, 'client'));
  });
  it('reads "/" and spaces as word breaks: proj/cli finds Projects/Client', () => {
    assert.ok(matchesPaletteQuery(client.search, 'proj/cli'));
    assert.ok(matchesPaletteQuery(client.search, 'proj cli'));
    assert.ok(!matchesPaletteQuery(client.search, 'proj/xyz'));
  });
  it('a dotted path matches with "/", and the account name narrows it', () => {
    assert.ok(matchesPaletteQuery(archived.search, 'archive/2025'));
    assert.ok(matchesPaletteQuery(archived.search, '2025 home'));
    assert.ok(!matchesPaletteQuery(archived.search, '2025 work'));
  });
  it('an empty query matches nothing', () => {
    assert.ok(!matchesPaletteQuery(sent.search, '  '));
  });
});
