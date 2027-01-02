import { Router } from 'express';
import { authenticator } from 'otplib';
import QRCode from 'qrcode';
import bcrypt from 'bcryptjs';
import { withTransaction } from '../services/db.js';
import { confirmationHolds, lockUnchangedSignIn, revokedTokensNote } from '../services/apiTokens.js';
import { requireAuth } from '../middleware/auth.js';
import { encrypt } from '../services/encryption.js';
import { accountChangeReauth, confirmReauth, reauthState, userForReauth } from '../services/apiTokenReauth.js';

const router = Router();
router.use(requireAuth);

// In-memory rate limiter for TOTP verification attempts (5 per 15 min per user)
const totpBuckets = new Map();
setInterval(() => {
  const now = Date.now();
  for (const [key, bucket] of totpBuckets) {
    if (now > bucket.resetAt) totpBuckets.delete(key);
  }
}, 5 * 60 * 1000);

function totpLimiter(req, res, next) {
  const key = req.session.userId;
  const now = Date.now();
  const bucket = totpBuckets.get(key);
  if (!bucket || now > bucket.resetAt) {
    totpBuckets.set(key, { count: 1, resetAt: now + 15 * 60 * 1000 });
    return next();
  }
  if (bucket.count >= 5) {
    res.setHeader('Retry-After', Math.ceil((bucket.resetAt - now) / 1000));
    return res.status(429).json({ error: 'Too many attempts. Try again later.' });
  }
  bucket.count++;
  next();
}

const SIGN_IN_CHANGED = { error: 'Your sign-in settings changed meanwhile. Try again.' };

// An authenticator that is on is turned off first, which takes the password.
const ALREADY_ON = { error: 'Two-factor authentication is already on. Turn it off before setting up another authenticator.' };

// GET /api/totp/setup — generate a new TOTP secret and QR code, and say what turning it on has to
// be confirmed with
router.get('/setup', async (req, res) => {
  const user = await userForReauth(req.session.userId);
  if (!user) return res.status(401).json({ error: 'Not authenticated' });
  if (user.totp_enabled) return res.status(409).json(ALREADY_ON);
  const username = user.username || 'user';

  const secret = authenticator.generateSecret(20);
  const otpauthUrl = authenticator.keyuri(username, 'MailFlow', secret);
  const qrCode = await QRCode.toDataURL(otpauthUrl);

  // Hold the secret in the session until the user verifies it (10 min TTL)
  req.session.pendingTOTPSecret = secret;
  req.session.pendingTOTPExpiry = Date.now() + 10 * 60 * 1000;

  res.json({ secret, qrCode, ...(await reauthState(req, user, await accountChangeReauth(user))) });
});

// POST /api/totp/enable — verify a code against the pending secret and save it. The code only shows
// that the caller has the new authenticator, so the change is confirmed as a recovery email change
// is: an authenticator confirms API tokens, the recovery email and SSO links from then on, and a
// session left open, or taken, must not be able to put its own in place.
router.post('/enable', totpLimiter, async (req, res) => {
  const { code } = req.body;
  if (!code) return res.status(400).json({ error: 'Code required' });

  const secret = req.session.pendingTOTPSecret;
  const expiry = req.session.pendingTOTPExpiry;
  if (!secret) return res.status(400).json({ error: 'No pending setup found. Start over.' });
  if (!expiry || Date.now() > expiry) {
    delete req.session.pendingTOTPSecret;
    delete req.session.pendingTOTPExpiry;
    return res.status(400).json({ error: 'Setup session expired. Start over.' });
  }

  if (!authenticator.verify({ token: String(code).replace(/\s/g, ''), secret })) {
    return res.status(400).json({ error: 'Invalid code — check your device clock and try again.' });
  }

  const user = await userForReauth(req.session.userId);
  if (!user) return res.status(401).json({ error: 'Not authenticated' });
  if (user.totp_enabled) return res.status(409).json(ALREADY_ON);
  const { refusal, confirmedWith, oidcProvider } = await confirmReauth(req, user, await accountChangeReauth(user));
  if (refusal) return res.status(refusal.status).set(refusal.headers ?? {}).json(refusal.body);

  const enabled = await withTransaction(async client => {
    if (!(await confirmationHolds(client, user, { confirmedWith, oidcProvider }))) return false;
    await client.query('UPDATE users SET totp_secret = $1, totp_enabled = true WHERE id = $2 AND totp_enabled = false', [encrypt(secret), user.id]);
    return true;
  });
  if (!enabled) return res.status(409).json(SIGN_IN_CHANGED);
  delete req.session.pendingTOTPSecret;
  delete req.session.pendingTOTPExpiry;

  res.json({ ok: true });
});

// POST /api/totp/cancel — discard a pending setup without enabling TOTP
router.post('/cancel', (req, res) => {
  delete req.session.pendingTOTPSecret;
  delete req.session.pendingTOTPExpiry;
  res.json({ ok: true });
});

// POST /api/totp/disable — disable 2FA after confirming password
router.post('/disable', totpLimiter, async (req, res) => {
  const { password } = req.body;
  if (!password) return res.status(400).json({ error: 'Password required' });

  const user = await userForReauth(req.session.userId);
  if (!user) return res.status(401).json({ error: 'User not found' });

  if (!user.password_hash) {
    return res.status(400).json({ error: 'Your account uses SSO login and has no password. Contact an administrator to disable 2FA.' });
  }
  const valid = await bcrypt.compare(password, user.password_hash);
  // Not 401: the client takes a 401 outside /auth/ for an expired session and signs out.
  if (!valid) return res.status(403).json({ error: 'Incorrect password' });

  // The API tokens this authenticator confirmed go with it (#617). Those confirmed with the
  // password, which was just given again, stay.
  const revoked = await withTransaction(async client => {
    // Not an authenticator set up, nor with a password replaced, since the password was checked.
    if (!(await lockUnchangedSignIn(client, user))) return null;
    await client.query('UPDATE users SET totp_secret = NULL, totp_enabled = false WHERE id = $1', [req.session.userId]);
    return (await client.query("DELETE FROM api_tokens WHERE user_id = $1 AND confirmed_with = 'totp'", [req.session.userId])).rowCount;
  });
  if (revoked === null) return res.status(409).json(SIGN_IN_CHANGED);
  if (revoked) console.log(`[totp] user ${req.session.userId} turned two-factor off${revokedTokensNote(revoked)}`);

  res.json({ ok: true });
});

export default router;
