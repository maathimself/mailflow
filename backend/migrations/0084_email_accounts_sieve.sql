-- ManageSieve server filters (#374): where an account's Sieve scripts live when that is not the
-- IMAP host on the standard port 4190. NULL means the default (the IMAP host, port 4190).
ALTER TABLE email_accounts
  ADD COLUMN IF NOT EXISTS sieve_host VARCHAR(255),
  ADD COLUMN IF NOT EXISTS sieve_port INTEGER;
