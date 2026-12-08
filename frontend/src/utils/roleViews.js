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

// Whether a change to an account's folder shows in the role view, given the folders its list
// came from. With none known yet (the list still loading), any folder of a listed account may.
export function roleViewShowsFolder(roleFolders, accountId, folder) {
  if (!Array.isArray(roleFolders)) return true;
  return roleFolders.some(f => f.accountId === accountId && f.path === folder);
}
