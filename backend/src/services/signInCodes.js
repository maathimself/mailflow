// One-time codes for the emailed-code sign-in step (services/secondFactor.js). On its own, with
// nothing but the database, so that src/cli/authRecovery.js can issue one without loading the
// mailer, whose imports start the whole server.
import crypto from 'crypto';
import { withTransaction } from './db.js';

// A new one-time sign-in code, not stored yet. Valid for 10 minutes from now.
export function newSignInCode() {
  const codeNum = crypto.randomBytes(3).readUIntBE(0, 3) % 900000 + 100000;
  const code = String(codeNum);
  return { code, expiresAt: new Date(Date.now() + 10 * 60 * 1000) };
}

// Store `signInCode` for the user, replacing any unused one. Only its hash is stored. False, and
// nothing stored, if the recovery email or password is no longer the one it was sent for (`sentFor`).
// Locks the user first, for the reasons in passwordReset.js.
export async function storeSignInCode(userId, { code, expiresAt }, sentFor = null) {
  const codeHash = crypto.createHash('sha256').update(code).digest('hex');
  return withTransaction(async client => {
    const { rows: [user] } = await client.query('SELECT recovery_email, password_hash FROM users WHERE id = $1 FOR UPDATE', [userId]);
    if (!user) return false;
    if (sentFor && (user.recovery_email !== sentFor.recovery_email || user.password_hash !== sentFor.password_hash)) return false;
    // Remove any previous unused OTPs for this user to prevent confusion
    await client.query('DELETE FROM email_otp_tokens WHERE user_id = $1 AND used_at IS NULL', [userId]);
    await client.query(
      'INSERT INTO email_otp_tokens (user_id, code_hash, expires_at) VALUES ($1, $2, $3)',
      [userId, codeHash, expiresAt]
    );
    return true;
  });
}

// Generate and store a code: what src/cli/authRecovery.js sign-in-code hands an admin.
export async function issueSignInCode(userId) {
  const signInCode = newSignInCode();
  await storeSignInCode(userId, signInCode);
  return signInCode;
}
