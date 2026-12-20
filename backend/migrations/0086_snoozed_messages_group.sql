-- Messages snoozed by one request share a snooze_group (#923): a conversation grouped by subject,
-- with no reply headers linking it, is snoozed as the reader saw it, and changing or ending that
-- snooze moves exactly those messages again. Records from before this keep a NULL group and go by
-- their reply chain, as they did.
ALTER TABLE snoozed_messages ADD COLUMN IF NOT EXISTS snooze_group UUID;
CREATE INDEX IF NOT EXISTS idx_snoozed_messages_group ON snoozed_messages(snooze_group) WHERE snooze_group IS NOT NULL;
