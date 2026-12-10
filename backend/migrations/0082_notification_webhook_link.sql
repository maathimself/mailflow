-- A link back to MailFlow in a webhook notification (#834): ntfy's Click header, Gotify's
-- client::notification click URL, or a url field in the generic JSON. Off unless the user turns it
-- on, since it sends the instance's address and the message's id to the notification server.
--
-- A constant default: PostgreSQL adds the column without rewriting the table.
ALTER TABLE notification_webhooks ADD COLUMN IF NOT EXISTS include_link BOOLEAN NOT NULL DEFAULT false;
