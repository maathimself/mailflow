import { query } from './db.js';
import { resolveSentFolder, resolveArchiveFolder, isAllMailFolder } from '../utils/mailUtils.js';

// The folder drafts are saved to: draftCopies.js resolveDraftsFolder, repeated here because that
// module loads the IMAP manager (../index.js), which this one, loaded by the message list, need not.
// Keep the two the same.
async function draftsFolder(account) {
  const mapped = account.folder_mappings?.drafts;
  if (mapped) return mapped;
  const result = await query(
    "SELECT path FROM folders WHERE account_id = $1 AND special_use = '\\Drafts' LIMIT 1",
    [account.id]
  );
  return result.rows[0]?.path || null;
}

// The All Inboxes row's other views (#856): one folder role across every account in All Inboxes,
// listed together as All Inboxes lists INBOX. Each account's folder is found as the rest of the
// app finds it (its folder mapping first, then the server's special-use flag), so the view shows
// the folder that sending, saving a draft and archiving actually use.
export const ROLE_VIEWS = Object.freeze({
  'role:sent': 'sent',
  'role:drafts': 'drafts',
  'role:archive': 'archive',
});

export function folderRoleOf(folder) {
  return Object.hasOwn(ROLE_VIEWS, folder) ? ROLE_VIEWS[folder] : null;
}

async function roleFolder(account, role) {
  if (role === 'sent') return resolveSentFolder(account.id, account.folder_mappings);
  if (role === 'drafts') return draftsFolder(account);
  const archive = await resolveArchiveFolder(account.id, account.folder_mappings);
  // Gmail archives into All Mail, which is not synced (it holds every message again), and an
  // archived Gmail message's row is dropped rather than moved there (services/archiveInbox.js).
  // There is nothing to list, so the account is left out of the view.
  if (archive && await isAllMailFolder(account.id, archive)) return null;
  return archive;
}

// [{ accountId, path }] for the accounts given (already scoped to All Inboxes), skipping an
// account without such a folder. In the accounts' order.
export async function resolveRoleFolders(accounts, role) {
  const found = await Promise.all(accounts.map(async account => {
    const path = await roleFolder(account, role);
    return path ? { accountId: account.id, path } : null;
  }));
  return found.filter(Boolean);
}
