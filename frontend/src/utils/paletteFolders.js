import { folderDelimiter, folderDisplayName } from './folderDisplay.js';

// The folders the command palette can open (#842): every folder of every account that holds mail
// (a \Noselect parent does not), named as the sidebar names it. `search` is what a query is matched
// against: the shown name, the full path with any delimiter read as "/", and, with more than one
// account, the account's name.
export function paletteFolders(accounts, foldersByAccount, t) {
  const out = [];
  const many = (accounts || []).length > 1;
  for (const account of accounts || []) {
    const list = foldersByAccount?.[account.id];
    if (!Array.isArray(list)) continue;
    for (const folder of list) {
      if (!folder?.path || folder.no_select) continue;
      const parts = folder.path.split(folderDelimiter(folder));
      // Some servers report a subfolder's whole path as its name; the sidebar shows the last part.
      const shown = folderDisplayName(folder, t, account.folder_mappings, list);
      const name = shown === folder.path ? parts[parts.length - 1] : shown;
      const path = parts.join('/');
      out.push({
        accountId: account.id,
        path: folder.path,
        name,
        // The parent folders, so two folders of one name can be told apart.
        where: parts.slice(0, -1).join('/'),
        account: many ? account.name : '',
        search: `${name} ${path} ${many ? account.name : ''}`.toLowerCase(),
      });
    }
  }
  return out;
}

// Whether a palette entry matches the query: every word of it, split on spaces and "/", appears
// in the entry's search text. "proj/cli" finds Projects/Client, "sent work" the Sent folder of an
// account named Work.
export function matchesPaletteQuery(search, query) {
  const words = String(query || '').toLowerCase().split(/[\s/]+/).filter(Boolean);
  if (!words.length) return false;
  return words.every(word => search.includes(word));
}
