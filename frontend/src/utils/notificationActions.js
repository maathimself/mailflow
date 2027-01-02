export const NOTIFICATION_ACTIONS = ['reply', 'delete', 'star', 'markRead', 'archive'];
export const DEFAULT_NOTIFICATION_ACTIONS = ['reply', 'delete', 'star'];

export function sanitizeNotificationActions(value) {
  if (!Array.isArray(value)) return DEFAULT_NOTIFICATION_ACTIONS;
  const seen = new Set();
  const clean = value.filter(action => {
    if (!NOTIFICATION_ACTIONS.includes(action) || seen.has(action) || seen.size >= 3) return false;
    seen.add(action);
    return true;
  });
  return clean.length ? clean : DEFAULT_NOTIFICATION_ACTIONS;
}
