// The All Inboxes row's other views (#856): Sent, Drafts or Archive across every account in All
// Inboxes. Selected with no account and one of these as the folder; the server lists each
// account's own folder for the role (backend services/folderRoleViews.js) and names the folders
// it used in the list's `roleFolders`.
export const ROLE_VIEWS = Object.freeze(['role:sent', 'role:drafts', 'role:archive']);

// i18n keys: the row and list header label, and the menu entry.
export const ROLE_VIEW_LABELS = Object.freeze({
  'role:sent': 'sidebar.allSent',
  'role:drafts': 'sidebar.allDrafts',
  'role:archive': 'sidebar.allArchive',
});

export function isRoleView(folder) {
  return ROLE_VIEWS.includes(folder);
}

// The folder an action on the list takes copies from (archive, and the guards that hide a row while
// it goes): an account's folder, All Inboxes' INBOX, or in a role view each account's own folder for
// the role, a test on the copy, since the folder differs by account. With the view's folders not
// known yet nothing matches, and the actions take the row's own message only.
export function listFolderScope({ selectedAccountId, selectedFolder, roleViewFolders }) {
  if (selectedAccountId) return selectedFolder;
  if (!isRoleView(selectedFolder)) return 'INBOX';
  const folders = Array.isArray(roleViewFolders) ? roleViewFolders : [];
  return message => folders.some(f => f.accountId === message?.account_id && f.path === message?.folder);
}

// Whether a change to an account's folder shows in the role view, given the folders its list
// came from. With none known yet (the list still loading), any folder of a listed account may.
export function roleViewShowsFolder(roleFolders, accountId, folder) {
  if (!Array.isArray(roleFolders)) return true;
  return roleFolders.some(f => f.accountId === accountId && f.path === folder);
}
