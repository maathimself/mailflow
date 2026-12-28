-- Whether a user's username is known to be theirs (GHSA-wp63-87pv-m7v5, GHSA-g4q2-76h7-mph6).
-- Single sign-on's "Match existing" and "Open" modes join a first SSO sign-in to the account whose
-- username equals the verified email (or the configured claim). A username chosen at registration
-- proves nothing: someone with an invite could register as a colleague's address and receive
-- that colleague's first SSO sign-in, admin rights from the group claim included, while keeping
-- their own password and session. SSO now joins only accounts whose username is confirmed.
--
-- Confirmed from now on: the setup account, a user an admin adds, a username an admin changes, an
-- account made by SSO, and an invited registration whose username is exactly the invited address.
--
-- Existing accounts start confirmed when the database still shows that: no password (made by SSO),
-- an admin, a used invite to the same address, or an admin_user_create event (kept 90 days). An
-- SSO link already on a password account does not confirm it: that link may be the takeover itself,
-- or come from a weaker second provider. Left unconfirmed, so refused at a first SSO sign-in until
-- the owner links SSO from Settings or an admin confirms them: older admin-made users, users an
-- admin renamed, invites since deleted, open registrations, and setups matching a non-email claim.
-- Users who already sign in with SSO are unaffected: a known identity is never matched by username.
--   node src/cli/authRecovery.js confirm-username <username>
ALTER TABLE users ADD COLUMN IF NOT EXISTS username_confirmed BOOLEAN NOT NULL DEFAULT FALSE;

UPDATE users u SET username_confirmed = TRUE
 WHERE u.password_hash IS NULL
    OR u.is_admin
    OR EXISTS (SELECT 1 FROM invites i
                WHERE i.used_by = u.id AND lower(trim(i.email)) = u.username)
    OR EXISTS (SELECT 1 FROM auth_events e
                WHERE e.user_id = u.id AND e.event_type = 'admin_user_create');
