-- Whether a user's username is known to be theirs (GHSA-wp63-87pv-m7v5, GHSA-g4q2-76h7-mph6).
-- Single sign-on's "Match existing" and "Open" modes join a first SSO sign-in to the account whose
-- username equals the verified email (or the configured claim). A username chosen at registration
-- proves nothing: someone with an invite could register as a colleague's address and receive
-- that colleague's first SSO sign-in, admin rights from the group claim included, while keeping
-- their own password and session. SSO now joins only accounts whose username is confirmed.
--
-- Confirmed at creation: the setup account, a user an admin adds or renames, an account made by
-- SSO, and an invited registration whose username is the address the invite went to. Existing
-- accounts start confirmed when one of those is known to have happened. Any other account is
-- linked to SSO by its owner, signed in, from Settings, or confirmed from the server console:
--   node src/cli/authRecovery.js confirm-username <username>
ALTER TABLE users ADD COLUMN IF NOT EXISTS username_confirmed BOOLEAN NOT NULL DEFAULT FALSE;

UPDATE users u SET username_confirmed = TRUE
 WHERE u.password_hash IS NULL
    OR u.is_admin
    OR EXISTS (SELECT 1 FROM invites i
                WHERE i.used_by = u.id AND lower(trim(i.email)) = u.username)
    OR EXISTS (SELECT 1 FROM user_identities ui
                WHERE ui.user_id = u.id AND ui.email_verified AND lower(trim(ui.email)) = u.username)
    OR EXISTS (SELECT 1 FROM auth_events e
                WHERE e.user_id = u.id AND e.event_type = 'admin_user_create');
