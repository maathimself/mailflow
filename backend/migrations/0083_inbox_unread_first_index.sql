-- no-transaction
-- A retry can encounter an invalid index left by an interrupted concurrent build.
DROP INDEX CONCURRENTLY IF EXISTS idx_messages_inbox_unread_first;
CREATE INDEX CONCURRENTLY idx_messages_inbox_unread_first
  ON messages (account_id, is_read, date DESC, id)
  WHERE is_deleted = false AND folder = 'INBOX';
