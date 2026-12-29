-- A rule forwards a message once (#940). The record of a forward was keyed by the message's row id
-- only, and a message stored again under a new row id was forwarded again: after the server
-- renumbers a folder (its UIDVALIDITY changes, as after a mailbox migration or restore, and
-- MailFlow reads the folder afresh) or after a setup backup is restored. The record now also keeps
-- what identifies the message itself: its account, Message-ID, sender, date and subject. Some senders
-- reuse a Message-ID for different messages, so the sender must match too, and the date or the
-- subject. The date is the server's arrival date, which a mailbox migration often resets; the
-- subject then still tells the message apart. A message without a Message-ID keeps the old behavior.
ALTER TABLE inbox_rule_forwards ADD COLUMN IF NOT EXISTS account_id UUID;
ALTER TABLE inbox_rule_forwards ADD COLUMN IF NOT EXISTS rfc_message_id VARCHAR(500);
ALTER TABLE inbox_rule_forwards ADD COLUMN IF NOT EXISTS message_date TIMESTAMPTZ;
ALTER TABLE inbox_rule_forwards ADD COLUMN IF NOT EXISTS message_from VARCHAR(500);
ALTER TABLE inbox_rule_forwards ADD COLUMN IF NOT EXISTS message_subject TEXT;

-- Past forwards whose message is still stored get their identity now, so a renumbering after the
-- upgrade doesn't send them again.
UPDATE inbox_rule_forwards f
   SET account_id = m.account_id, rfc_message_id = m.message_id, message_date = m.date,
       message_from = lower(m.from_email), message_subject = m.subject
  FROM messages m
 WHERE m.id = f.message_id AND f.rfc_message_id IS NULL AND m.message_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_inbox_rule_forwards_identity
  ON inbox_rule_forwards (rule_id, account_id, rfc_message_id)
  WHERE rfc_message_id IS NOT NULL;
