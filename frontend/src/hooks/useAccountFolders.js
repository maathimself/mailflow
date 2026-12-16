import { useEffect } from 'react';
import { useStore } from '../store/index.js';
import { api } from '../utils/api.js';

// One request per account at a time, however many components ask.
const inFlight = new Map();

export function loadAccountFolders(accountId) {
  if (!accountId || useStore.getState().folders[accountId]) return Promise.resolve();
  if (inFlight.has(accountId)) return inFlight.get(accountId);
  const request = api.getFolders(accountId)
    .then(list => { if (Array.isArray(list)) useStore.getState().setFolders(accountId, list); })
    .catch(() => {})
    .finally(() => { inFlight.delete(accountId); });
  inFlight.set(accountId, request);
  return request;
}

// An account's folder list, loaded when missing. The sidebar loads lists only for expanded
// accounts (and ones holding a favorite), so in All Inboxes a message's account often has none,
// and what depends on it, such as whether the account has a spam folder for "Mark as spam",
// read as absent.
export function useAccountFolders(accountId) {
  const folders = useStore(s => (accountId ? s.folders[accountId] : undefined));
  useEffect(() => {
    if (accountId && !folders) loadAccountFolders(accountId);
  }, [accountId, folders]);
  return folders || EMPTY;
}

const EMPTY = [];
