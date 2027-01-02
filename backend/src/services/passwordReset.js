// One-time password reset links: emailed by "Forgot password?" (routes/auth.js), or printed on the
// server for someone no email can reach (cli/authRecovery.js).
import crypto from 'crypto';
import { withTransaction } from './db.js';

const LINK_MS = 60 * 60 * 1000;

export function newResetLink() {
  const token = crypto.randomBytes(32).toString('hex');
  return {
    url: `${process.env.APP_URL || ''}/?reset_token=${token}`,
    tokenHash: crypto.createHash('sha256').update(token).digest('hex'),
    expiresAt: new Date(Date.now() + LINK_MS),
  };
}

// Makes the link work, and any earlier one of the user stop working. `sentFor` is the user row an
// emailed link was sent for: false, and nothing saved, if the recovery email or password has changed
// since. The user is locked first, as by everything that changes an account and then deletes what was
// sent for it, so neither waits on the other and two links cannot both be saved.
export async function saveResetLink(userId, { tokenHash, expiresAt }, sentFor = null) {
  return withTransaction(async client => {
    const { rows: [user] } = await client.query('SELECT recovery_email, password_hash FROM users WHERE id = $1 FOR UPDATE', [userId]);
    if (!user) return false;
    if (sentFor && (user.recovery_email !== sentFor.recovery_email || user.password_hash !== sentFor.password_hash)) return false;
    await client.query('DELETE FROM password_reset_tokens WHERE user_id = $1', [userId]);
    await client.query(
      'INSERT INTO password_reset_tokens (user_id, token_hash, expires_at) VALUES ($1, $2, $3)',
      [userId, tokenHash, expiresAt]
    );
    return true;
  });
}
