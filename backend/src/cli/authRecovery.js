// Sign-in recovery from the server, for when no admin can get in through the web.
//
//   docker compose exec backend node src/cli/authRecovery.js reset-password <username>
//   docker compose exec backend node src/cli/authRecovery.js sign-in-code <username>
//   docker compose exec backend node src/cli/authRecovery.js disable-2fa <username>
//   docker compose exec backend node src/cli/authRecovery.js confirm-username <username>
//   (a native install: run `node src/cli/authRecovery.js ...` in the backend directory, with
//   the same environment as the service)
//
// reset-password prints a one-time link to choose a new password, for a user the "Forgot password?"
// email cannot reach, as on a server without System Email. An authenticator stays on.
// sign-in-code prints a one-time code for a user whose sign-in is waiting for an emailed code,
// as it does when two-factor is required and the email cannot be sent (services/secondFactor.js
// fails closed there). The user enters it on that screen within 10 minutes.
// disable-2fa turns off a user's authenticator, as Settings → Users does, for someone who has
// lost it when no other admin can sign in. Their API tokens go too, as they do there.
// confirm-username lets single sign-on join an account by its username, for a user who registered
// before that was checked and cannot sign in with a password to link SSO themselves, as when
// password sign-in is off (GHSA-wp63-87pv-m7v5). Run it only once you know the username is that
// person's own address. It lists what can already sign in to the account (a password, linked
// single sign-on, API tokens) and asks for --force while any of that exists, since it stays.
// All are written to the security log, by "server console".
import { query, pool, withTransaction } from '../services/db.js';
import { issueSignInCode } from '../services/signInCodes.js';
import { newResetLink, saveResetLink } from '../services/passwordReset.js';

const ACTOR = 'server console';
const USAGE = `Usage:
  node src/cli/authRecovery.js reset-password <username>  one-time link to choose a new password
  node src/cli/authRecovery.js sign-in-code <username>   one-time code for the emailed-code sign-in step
  node src/cli/authRecovery.js disable-2fa <username>    turn off the user's authenticator app
  node src/cli/authRecovery.js confirm-username <username> [--force]  let single sign-on join this account by its username`;

const log = (eventType, user) => query(
  `INSERT INTO auth_events (event_type, username, user_id, actor_username, ip, success)
   VALUES ($1, $2, $3, $4, NULL, true)`,
  [eventType, user.username, user.id, ACTOR]
);

async function findUser(raw) {
  const username = String(raw || '').toLowerCase().trim();
  if (!username) throw new Error(USAGE);
  const { rows: [user] } = await query(
    'SELECT id, username, totp_enabled, recovery_email, username_confirmed, password_hash IS NOT NULL AS has_password FROM users WHERE username = $1',
    [username]
  );
  if (!user) throw new Error(`No user named "${username}".`);
  return user;
}

async function resetPassword(user) {
  const { rows } = await query("SELECT value FROM system_settings WHERE key = 'internal_auth_disabled'");
  if (rows[0]?.value === 'true') throw new Error('Password sign-in is turned off on this server, so a new password could not be used.');
  if (!user.has_password) throw new Error(`${user.username} has no password: they sign in through single sign-on.`);
  const link = newResetLink();
  await saveResetLink(user.id, link);
  await log('admin_password_reset_link', user);
  console.log(`Password reset link for ${user.username}:`);
  console.log(link.url);
  console.log(`Valid until ${link.expiresAt.toISOString()}, once. Anyone with it can choose the password, so send it privately.`);
  console.log('Using it signs out every session and removes API tokens, trusted devices and linked single sign-on.');
  if (user.totp_enabled) console.log('Their authenticator app stays on. If that is lost too, also run disable-2fa.');
}

async function signInCode(user) {
  if (user.totp_enabled) {
    throw new Error(`${user.username} signs in with an authenticator app, which a code cannot replace. If it is lost, run disable-2fa first.`);
  }
  if (!user.recovery_email) {
    throw new Error(`${user.username} has no recovery email, so their sign-in asks them to set up an authenticator app, not for a code.`);
  }
  const { code, expiresAt } = await issueSignInCode(user.id);
  await log('admin_sign_in_code', user);
  console.log(`Sign-in code for ${user.username}: ${code}`);
  console.log(`Valid until ${expiresAt.toISOString()}, once. Any earlier unused code no longer works.`);
  console.log('They sign in with their password (or single sign-on), then enter it on the "Check your email" screen.');
}

async function disableTwoFactor(user) {
  if (!user.totp_enabled) {
    console.log(`${user.username} has no authenticator app turned on. Nothing changed.`);
    return;
  }
  const revoked = await withTransaction(async client => {
    await client.query('UPDATE users SET totp_secret = NULL, totp_enabled = false WHERE id = $1', [user.id]);
    return (await client.query('DELETE FROM api_tokens WHERE user_id = $1', [user.id])).rowCount;
  });
  await log('admin_totp_disable', user);
  console.log(`Turned off the authenticator app for ${user.username}${revoked ? `, and deleted their ${revoked} API token${revoked === 1 ? '' : 's'}` : ''}.`);
  console.log('If two-factor is required, they set up a new one, or get an emailed code, at their next sign-in.');
}

// Whatever else lets someone into the account. A username someone else registered can come with
// their own sign-ins already attached, which confirming would leave in place.
async function accessOf(user) {
  const [{ rows: identities }, { rows: [tokens] }] = await Promise.all([
    query(`SELECT p.name AS provider, i.email FROM user_identities i
           LEFT JOIN oidc_providers p ON p.id = i.provider_id WHERE i.user_id = $1 ORDER BY i.created_at`, [user.id]),
    query('SELECT COUNT(*)::int AS n FROM api_tokens WHERE user_id = $1', [user.id]),
  ]);
  const lines = [];
  if (user.has_password) lines.push('a password');
  for (const i of identities) lines.push(`single sign-on through ${i.provider || 'a removed provider'}${i.email ? ` as ${i.email}` : ''}`);
  if (user.totp_enabled) lines.push('an authenticator app');
  if (tokens.n) lines.push(`${tokens.n} API token${tokens.n === 1 ? '' : 's'}`);
  if (user.recovery_email && user.recovery_email !== user.username) lines.push(`the recovery email ${user.recovery_email}`);
  return lines;
}

async function confirmUsername(user, { force }) {
  if (user.username_confirmed) {
    console.log(`${user.username} is already confirmed. Nothing changed.`);
    return;
  }
  const access = await accessOf(user);
  if (access.length && !force) {
    console.log(`${user.username} can already be signed in to with:`);
    for (const line of access) console.log(`  - ${line}`);
    console.log('Whoever set these up keeps them after confirming. If you are not sure that was this person, first set a new');
    console.log('password in Settings → Users: that signs out every session and removes API tokens and, while password sign-in');
    console.log('is on, single sign-on links. Also check the authenticator app and recovery email are theirs. Then confirm with:');
    console.log(`  node src/cli/authRecovery.js confirm-username ${user.username} --force`);
    throw new Error('Nothing changed.');
  }
  await query('UPDATE users SET username_confirmed = true WHERE id = $1', [user.id]);
  await log('admin_username_confirm', user);
  console.log(`Single sign-on can now join ${user.username} at their next sign-in.`);
}

const COMMANDS = { 'reset-password': resetPassword, 'sign-in-code': signInCode, 'disable-2fa': disableTwoFactor, 'confirm-username': confirmUsername };

const [command, username, ...flags] = process.argv.slice(2);
let exitCode = 0;
try {
  const run = COMMANDS[command];
  if (!run) throw new Error(USAGE);
  await run(await findUser(username), { force: flags.includes('--force') });
} catch (err) {
  console.error(err.message);
  exitCode = 1;
} finally {
  await pool.end().catch(() => {});
}
process.exit(exitCode);
