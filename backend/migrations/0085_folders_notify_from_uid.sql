-- New-mail notifications only for mail that arrived after MailFlow first looked at a folder (#912).
-- notify_from_uid is the folder's UIDNEXT when a sync first selected it, taken under the UIDVALIDITY
-- in notify_uid_validity: mail below it was already there, and a first sync stores it without
-- alerting. NULL, or a UIDVALIDITY that is no longer the folder's, means no sync has looked yet in
-- this UID epoch. Folders that existed before this get 0 under their current UIDVALIDITY, so an
-- upgrade holds nothing back.
ALTER TABLE folders
  ADD COLUMN IF NOT EXISTS notify_from_uid BIGINT,
  ADD COLUMN IF NOT EXISTS notify_uid_validity BIGINT;
UPDATE folders SET notify_from_uid = 0, notify_uid_validity = uid_validity WHERE notify_from_uid IS NULL;
