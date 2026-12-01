ALTER TABLE messages ADD COLUMN IF NOT EXISTS bimi_domain TEXT;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS bimi_authserv_id TEXT;

CREATE INDEX IF NOT EXISTS idx_messages_bimi_domain ON messages (bimi_domain, account_id, bimi_authserv_id) WHERE bimi_domain IS NOT NULL;
