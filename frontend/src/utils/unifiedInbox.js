export function isAccountInUnifiedInbox(account) {
  return !!account?.enabled && account.include_in_unified_inbox !== false;
}

export function accountAffectsUnifiedInbox(accounts, accountId) {
  const account = accounts.find(candidate => candidate.id === accountId);
  return isAccountInUnifiedInbox(account);
}

export function unifiedUnreadTotal(byAccount, accounts) {
  return accounts.reduce((total, account) => (
    isAccountInUnifiedInbox(account)
      ? total + (Number(byAccount[account.id]) || 0)
      : total
  ), 0);
}

// Shared by socket flag events and successful HTTP read completions.
export function readChangeAffectsInbox(change, state, fallback = {}) {
  if (typeof change?.is_read !== 'boolean') return false;
  const accountId = change.accountId ?? fallback.accountId;
  const folder = change.folder ?? fallback.folder;
  if (folder != null && folder !== 'INBOX') return false;
  if (accountId == null) return true;
  if (state.selectedAccountId != null) return accountId === state.selectedAccountId;
  const known = state.accounts.some(account => account.id === accountId);
  return !known || accountAffectsUnifiedInbox(state.accounts, accountId);
}
