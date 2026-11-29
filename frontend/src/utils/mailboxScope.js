// The Gmail layout's sidebar names mailboxes by what they are (Sent, Drafts, a label), not by one
// account's folder path. With no account selected such a row covers every account in All
// Inboxes, so its name is a token kept in selectedFolder, beside the existing Snoozed and
// Scheduled sentinels; the list resolves it to [accountId, path] pairs for the server, and the
// sidebar adds up the same pairs' counts. With one account selected the sidebar uses that
// account's real paths instead, so the rest of the app sees an ordinary folder.
import { folderDelimiter, folderRole } from './folderDisplay.js';
import { isAccountInUnifiedInbox } from './unifiedInbox.js';
import { unreadBadge, totalBadge } from './unreadBadge.js';
import { SNOOZED_FOLDER } from './snoozeFolder.js';

export const STARRED_VIEW = '\u0000starred';
const ROLE_PREFIX = '\u0000role:';
const LABEL_PREFIX = '\u0000label:';

export const AGGREGATE_ROLES = ['sent', 'drafts', 'spam', 'trash', 'archive'];

export const roleToken = (role) => `${ROLE_PREFIX}${role}`;
export const labelToken = (key) => `${LABEL_PREFIX}${key}`;

// { kind: 'role' | 'label' | 'starred', value } for a token, otherwise null.
export function parseScopeToken(folder) {
  if (typeof folder !== 'string') return null;
  if (folder === STARRED_VIEW) return { kind: 'starred', value: null };
  if (folder.startsWith(ROLE_PREFIX)) {
    const role = folder.slice(ROLE_PREFIX.length);
    return AGGREGATE_ROLES.includes(role) ? { kind: 'role', value: role } : null;
  }
  if (folder.startsWith(LABEL_PREFIX)) {
    const key = folder.slice(LABEL_PREFIX.length);
    try {
      const parts = key.split('/');
      if (!parts.length || parts.some(part => !part || encodeURIComponent(decodeURIComponent(part)) !== part)) return null;
      return { kind: 'label', value: key };
    } catch { return null; }
  }
  return null;
}

export const isScopeToken = (folder) => parseScopeToken(folder) !== null;

// A folder the server can list: present, selectable.
const usable = (folder) => folder && typeof folder.path === 'string' && folder.path && !folder.no_select;

// An account's folder for a role. A usable mapping wins over the server's flag, as the backend's
// role resolvers do (#623); then the flagged folder. Null when the account has none.
export function roleFolder(account, accountFolders, role) {
  if (!Array.isArray(accountFolders)) return null;
  if (role === 'inbox') return accountFolders.find(f => f?.path?.toUpperCase() === 'INBOX') || null;
  const mapped = account?.folder_mappings?.[role];
  if (mapped) {
    const hit = accountFolders.find(f => f?.path === mapped);
    if (usable(hit) && !(role === 'archive' && String(hit.special_use).toLowerCase() === '\\all')) return hit;
  }
  return accountFolders.find(f => usable(f) && folderRole({ path: f.path, special_use: f.special_use }, null) === role)
    || accountFolders.find(f => usable(f) && String(f.special_use).toLowerCase() !== '\\all' && f[`${role}_rule`]) || null;
}

export function accountRoles(account, folders) {
  return Object.fromEntries(['inbox', ...AGGREGATE_ROLES].map(role => [role, roleFolder(account, folders, role)]));
}

// A label is not a winning role or one of Gmail's virtual special-use folders.
export function isLabelFolder(folder, roles) {
  if (!folder || typeof folder.path !== 'string' || !folder.path) return false;
  if (folder.path.toUpperCase() === 'INBOX') return false;
  if (['\\all', '\\important', '\\flagged'].includes(String(folder.special_use || '').toLowerCase())) return false;
  if (Object.values(roles || {}).some(winner => winner?.path === folder.path)) return false;
  // MailFlow's own Snoozed folder has its own row.
  const parts = folder.path.split(folderDelimiter(folder));
  if (parts.length === 1 && parts[0] === SNOOZED_FOLDER
    || parts.length === 2 && parts[0].toUpperCase() === 'INBOX' && parts[1] === SNOOZED_FOLDER) return false;
  return true;
}

// The same label in different accounts: its path split on that account's delimiter, rejoined
// with '/'. Encode each segment so a literal slash cannot collide with a hierarchy separator.
// "Work.Clients" on a '.' server and "Work/Clients" on a '/' server are one label.
const segments = (folder) => folder.path.split(folderDelimiter(folder)).map(encodeURIComponent);

// An INBOX-namespaced label drops the prefix unless its account also has the real root of that
// name, even an implied root (roots: the account's top-level keys): then it keeps
// INBOX/ throughout that subtree, so the two stay distinct folders.
export function labelKey(folder, roots = new Set()) {
  const parts = segments(folder);
  const bare = parts.length > 1 && parts[0].toUpperCase() === 'INBOX' && !roots.has(parts[1]);
  return (bare ? parts.slice(1) : parts).join('/');
}

export const labelKeyDisplay = (key) => key.split('/').map(decodeURIComponent).join(' / ');

// An account's labels with their keys, its roles chosen and its paths split once. Targets, tree
// and the account switcher all read this.
export function accountLabels(account, list) {
  const roles = accountRoles(account, list);
  const roots = new Set(list.filter(f => typeof f?.path === 'string').map(f => segments(f)[0]));
  return list.filter(f => isLabelFolder(f, roles)).map(folder => ({ folder, key: labelKey(folder, roots) }));
}

// Additions and removals are safe; replacing a known account's target changes the view's meaning.
export function labelTargetsReplaced(before, after) {
  return before.some(([id, path]) => after.some(([nextId, nextPath]) => id === nextId && path !== nextPath));
}

// Accounts an aggregate row covers: those in All Inboxes (the user's opt-out holds). includeAll
// is for one selected account, which the switcher offers whether or not it is in All Inboxes.
export function aggregateAccounts(accounts, { includeAll = false } = {}) {
  return (accounts || []).filter(account => (includeAll ? !!account?.enabled : isAccountInUnifiedInbox(account)));
}

// Only covered accounts can delay an aggregate mailbox; failures count as settled.
export function aggregateFoldersPending(token, accounts, folders, errors) {
  const parsed = typeof token === 'string' ? parseScopeToken(token) : token;
  if (!parsed || parsed.kind === 'starred') return false;
  return aggregateAccounts(accounts).some(account => !Array.isArray(folders?.[account.id]) && !errors?.[account.id]);
}

// The [accountId, path] pairs for a token, at most one per account, from the accounts whose
// folders are loaded. Starred is a flag, not a folder, and any other view is no token: no pairs.
export function aggregateTargets(token, accounts, folders, options) {
  const parsed = typeof token === 'string' ? parseScopeToken(token) : token;
  if (!parsed || parsed.kind === 'starred') return [];
  const pairs = [];
  for (const account of aggregateAccounts(accounts, options)) {
    const list = folders?.[account.id];
    if (!Array.isArray(list)) continue;
    const folder = parsed.kind === 'role'
      ? roleFolder(account, list, parsed.value)
      : accountLabels(account, list).find(label => usable(label.folder) && label.key === parsed.value)?.folder;
    if (folder) pairs.push([account.id, folder.path]);
  }
  return pairs;
}

// One badge for several folders. Known counts are added; the sum is approximate when any folder
// is unknown or stale, as All Inboxes is; no badge when none is known. kind 'total' for Drafts.
export function combinedBadge(folderList, { kind = 'unread', max = null } = {}) {
  let count = 0;
  let known = false;
  let stale = false;
  for (const folder of folderList) {
    const value = kind === 'total' ? folder?.total_count : folder?.unread_count;
    if (!folder || folder.counts_known === false || !Number.isFinite(value)) { stale = true; continue; }
    known = true;
    count += value;
    if (folder.counts_stale) stale = true;
  }
  if (!known) return null;
  return kind === 'total' ? totalBadge({ count, stale }) : unreadBadge({ count, stale, max });
}

// The folder objects behind a list of pairs.
export function targetFolders(pairs, folders) {
  return pairs.map(([accountId, path]) => (folders?.[accountId] || []).find(f => f?.path === path) || null);
}

// The labels of the given accounts as one tree, keyed by labelKey. A node lists the real folder of
// each account that has it (members); a parent implied only by its children has none. With one
// account this is that account's label tree; rank (path -> position) keeps its saved order.
export function mergedLabelTree(accounts, folders, { isHidden = () => false, rank = null } = {}) {
  const nodes = new Map();
  const ensure = (key) => {
    let node = nodes.get(key);
    if (!node) {
      const parts = key.split('/');
      node = { key, name: decodeURIComponent(parts[parts.length - 1]), members: [], children: [], hidden: true };
      nodes.set(key, node);
    }
    return node;
  };
  for (const account of accounts || []) {
    for (const { folder, key } of accountLabels(account, folders?.[account.id] || [])) {
      const node = ensure(key);
      // A \Noselect folder only holds others: like a parent implied by a path, it has no member.
      if (!folder.no_select && !node.members.some(m => m.accountId === account.id)) {
        node.members.push({ accountId: account.id, path: folder.path, folder });
        if (!isHidden(account.id, folder.path)) node.hidden = false;
      }
      const parts = key.split('/');
      for (let depth = 1; depth < parts.length; depth += 1) ensure(parts.slice(0, depth).join('/'));
    }
  }
  const position = (node) => {
    const path = node.members[0]?.path;
    return rank && path != null && rank.has(path) ? rank.get(path) : null;
  };
  const order = (a, b) => {
    const ra = position(a);
    const rb = position(b);
    if (ra != null && rb != null) return ra - rb;
    if (ra != null) return -1;
    if (rb != null) return 1;
    return a.key.localeCompare(b.key);
  };
  const roots = [];
  for (const node of [...nodes.values()].sort(order)) {
    const cut = node.key.lastIndexOf('/');
    const parent = cut > 0 ? nodes.get(node.key.slice(0, cut)) : null;
    (parent ? parent.children : roots).push(node);
  }
  // A parent known only from a path (e.g. Gmail's [Gmail], once its system folders are gone)
  // and with nothing left under it is not a label.
  const prune = (list) => list.filter(node => {
    node.children = prune(node.children);
    if (!node.members.length) node.hidden = node.children.every(child => child.hidden);
    return node.members.length > 0 || node.children.length > 0;
  });
  return prune(roots);
}

// The unread folders under a merged node, itself included, skipping hidden labels below it.
export function mergedSubtreeFolders(node, { includeChildren = false } = {}) {
  const out = node.members.filter(m => !m.folder.no_select).map(m => m.folder);
  if (includeChildren) {
    for (const child of node.children) if (!child.hidden) out.push(...mergedSubtreeFolders(child, { includeChildren: true }));
  }
  return out;
}

// What the list header calls a token's view: the sidebar's name for it.
export function scopeTokenLabel(token, t) {
  if (!token) return '';
  if (token.kind === 'starred') return t('sidebar.gmail.starred');
  if (token.kind === 'role') return t(`folders.${token.value}`);
  return decodeURIComponent(token.value.split('/').pop());
}
