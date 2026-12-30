import { Router } from 'express';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { authenticator } from 'otplib';
import QRCode from 'qrcode';
import { query, pool, withTransaction } from '../services/db.js';
import { imapManager } from '../index.js';
import { decrypt, encrypt } from '../services/encryption.js';
import { pushConfigured } from '../services/pushNotifications.js';
import { validateHost, resolveForConnection } from '../services/hostValidation.js';
import { createSmtpTransport } from '../services/smtpTransport.js';
import { getConnectionPolicy } from '../services/connectionPolicy.js';
import { authLimiterConfig } from '../services/authLimiter.js';
import { logAuthEvent } from '../services/authEvents.js';
import { buildEndSessionUrl } from './oidc.js';
import { invalidateGlobalCategorizationCache } from '../services/categorizer.js';
import { sanitizeGtdPrefs } from '../utils/gtdPrefs.js';
import { sanitizeRightSidebarPrefs } from '../utils/rightSidebarPrefs.js';
import { kv } from '../services/kvStore.js';
import { destroyUserSessions } from '../services/userSessions.js';
import { touchLastSeen } from '../services/lastSeen.js';
import { removeIdentitiesForPasswordReset } from '../services/userIdentities.js';
import { aiEnabledForNewUser } from '../services/aiNewUsers.js';
import { firstUserRegistrationAllowed } from '../services/firstUserRegistration.js';
import { consume as rlConsume, reset as rlReset } from '../services/rateLimiter.js';
import { beginSecondFactor, completePendingLogin, createTrustedDevice, maskEmail, pendingSignIn, sendEmailOtpCode } from '../services/secondFactor.js';
import { confirmReauth, reauthFor, reauthState, userForReauth } from '../services/apiTokenReauth.js';
import { sendSystemEmail } from '../services/mailer.js';
import { DEFAULT_SESSION_DAYS, parseSessionDays, rememberSessionDays, sessionLifetimeMs } from '../services/sessionLifetime.js';
import { passwordProblem } from '../services/accountRules.js';
import { STASH_TOKEN_RE, putStash, takeStash, clearSessionStashes } from '../services/lockComposeStash.js';

const router = Router();

// A precomputed valid bcrypt hash used to equalize login timing when the account
// doesn't exist or is SSO-only, so response latency doesn't leak account existence.
const DUMMY_PASSWORD_HASH = bcrypt.hashSync('mailflow-timing-equalizer', 12);

function rateLimit(config) {
  return async (req, res, next) => {
    const { maxRequests, windowMs } = config;
    const key = `auth:${req.ip}`;
    const { limited, resetMs } = await rlConsume(key, maxRequests, windowMs);
    if (limited) {
      res.setHeader('Retry-After', Math.ceil(resetMs / 1000));
      return res.status(429).json({ error: 'Too many attempts. Please try again later.' });
    }
    res.locals.resetRateLimit = () => rlReset(key);
    next();
  };
}
const authLimiter = rateLimit(authLimiterConfig);

router.post('/register', authLimiter, async (req, res) => {
  const { username, password, inviteToken } = req.body;
  if (!username || !password) return res.status(400).json({ error: 'Username and password required' });
  // The rules every other password route applies; registration had none, so an account could be
  // made with a one-character password, and bcrypt ignored anything past 72 bytes.
  const passwordIssue = passwordProblem(password);
  if (passwordIssue) return res.status(400).json({ error: passwordIssue });
  const trimmedUsername = username.toLowerCase().trim();
  if (trimmedUsername.length < 1 || trimmedUsername.length > 120) {
    return res.status(400).json({ error: 'Username must be between 1 and 120 characters' });
  }
  // eslint-disable-next-line no-control-regex -- intentionally rejecting control characters
  if (/[\x00-\x1f\x7f]/.test(trimmedUsername)) {
    return res.status(400).json({ error: 'Username contains invalid characters' });
  }

  // Hash before opening the transaction — bcrypt is intentionally slow and we
  // don't want to hold a DB connection open while it runs.
  const hash = await bcrypt.hash(password, 12);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Advisory lock serializes the "first user becomes admin" check and invite
    // token validation across concurrent registrations.  Released automatically
    // at COMMIT / ROLLBACK.  The magic number is arbitrary but fixed.
    await client.query('SELECT pg_advisory_xact_lock(7936352)');

    const countResult = await client.query('SELECT COUNT(*) as count FROM users');
    const isSetupAccount = parseInt(countResult.rows[0].count) === 0 && firstUserRegistrationAllowed();

    if (!isSetupAccount) {
      const settingResult = await client.query(
        "SELECT key, value FROM system_settings WHERE key IN ('registration_open', 'internal_auth_disabled')"
      );
      const settingsMap = {};
      for (const row of settingResult.rows) settingsMap[row.key] = row.value;

      if (settingsMap.internal_auth_disabled === 'true') {
        await client.query('ROLLBACK');
        return res.status(403).json({ error: 'Password-based registration is disabled. Please sign in with your SSO provider.' });
      }

      const registrationOpen = settingsMap.registration_open === 'true';

      if (!registrationOpen) {
        if (!inviteToken) {
          await client.query('ROLLBACK');
          return res.status(403).json({ error: 'Registration is currently by invitation only.' });
        }
        // FOR UPDATE locks the invite row so a second concurrent request using
        // the same token blocks until this transaction commits or rolls back.
        const inviteResult = await client.query(
          `SELECT id FROM invites
           WHERE token = $1 AND used_at IS NULL AND expires_at > NOW()
           FOR UPDATE`,
          [inviteToken]
        );
        if (!inviteResult.rows.length) {
          await client.query('ROLLBACK');
          return res.status(403).json({ error: 'Invalid or expired invite link.' });
        }
      } else if (inviteToken) {
        const inviteResult = await client.query(
          `SELECT id FROM invites
           WHERE token = $1 AND used_at IS NULL AND expires_at > NOW()
           FOR UPDATE`,
          [inviteToken]
        );
        if (!inviteResult.rows.length) {
          await client.query('ROLLBACK');
          return res.status(403).json({ error: 'Invalid or expired invite link.' });
        }
      }
    }

    // The setup account's username is confirmed: whoever runs the server chose it. Anyone else's is
    // confirmed only by the invite below (GHSA-wp63-87pv-m7v5).
    const result = await client.query(
      'INSERT INTO users (username, password_hash, is_admin, ai_enabled, username_confirmed) VALUES ($1, $2, $3, $4, $3) RETURNING id, username, is_admin',
      [username.toLowerCase().trim(), hash, isSetupAccount, await aiEnabledForNewUser(client)]
    );
    const newUser = result.rows[0];

    if (isSetupAccount) {
      await client.query(
        `INSERT INTO system_settings (key, value, updated_at) VALUES ('registration_open', 'false', NOW())
         ON CONFLICT (key) DO UPDATE SET value = 'false', updated_at = NOW()`
      );
    }

    if (inviteToken) {
      const inviteUpdateResult = await client.query(
        `UPDATE invites SET used_by = $1, used_at = NOW() WHERE token = $2 RETURNING email`,
        [newUser.id, inviteToken]
      );
      const inviteEmail = inviteUpdateResult.rows[0]?.email;
      if (inviteEmail) {
        // A username chosen here proves nothing about who owns it, so single sign-on joins this
        // account only when it is the address the invite was sent to (GHSA-wp63-87pv-m7v5).
        const invited = inviteEmail.toLowerCase().trim();
        await client.query(
          'UPDATE users SET recovery_email = $1, username_confirmed = (username = $3) WHERE id = $2',
          [invited, newUser.id, invited]
        );
      }
    }

    await client.query('COMMIT');

    // Regenerate session ID to prevent session fixation before elevating privileges
    await new Promise((resolve, reject) => req.session.regenerate(err => err ? reject(err) : resolve()));
    req.session.userId = newUser.id;
    req.session.username = newUser.username;
    req.session.isAdmin = newUser.is_admin;
    imapManager.connectAllForUser(newUser.id);
    res.json({ user: { id: newUser.id, username: newUser.username, displayName: null, avatar: null, isAdmin: newUser.is_admin, totpEnabled: false } });
  } catch (err) {
    await client.query('ROLLBACK').catch(rbErr => console.error('Registration ROLLBACK error:', rbErr.message));
    if (err.code === '23505') return res.status(409).json({ error: 'Username already taken' });
    console.error('Registration error:', err.message);
    res.status(500).json({ error: 'Registration failed' });
  } finally {
    client.release();
  }
});

router.post('/login', authLimiter, async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) return res.status(400).json({ error: 'Username and password required' });

  try {
    const authSetting = await query(
      "SELECT value FROM system_settings WHERE key = 'internal_auth_disabled'"
    );
    if (authSetting.rows[0]?.value === 'true') {
      return res.status(403).json({ error: 'Password login is disabled. Please sign in with your SSO provider.' });
    }

    const result = await query('SELECT * FROM users WHERE username = $1', [username.toLowerCase().trim()]);
    const user = result.rows[0];
    if (!user) {
      // Run a dummy bcrypt compare so the response time doesn't reveal whether the
      // username exists (equalize with the real-user path below).
      await bcrypt.compare(password, DUMMY_PASSWORD_HASH);
      logAuthEvent('login_fail', { username: username.toLowerCase().trim(), ip: req.ip, success: false });
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    if (!user.password_hash) {
      await bcrypt.compare(password, DUMMY_PASSWORD_HASH); // equalize timing for SSO-only accounts
      logAuthEvent('login_fail', { username: user.username, userId: user.id, ip: req.ip, success: false });
      return res.status(401).json({ error: 'This account uses single sign-on. Please sign in with your SSO provider.' });
    }
    const valid = await bcrypt.compare(password, user.password_hash);
    if (!valid) {
      logAuthEvent('login_fail', { username: user.username, userId: user.id, ip: req.ip, success: false });
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    // Regenerate session ID before storing any auth state to prevent session fixation
    await new Promise((resolve, reject) => req.session.regenerate(err => err ? reject(err) : resolve()));

    // The second step, if this sign-in needs one: the user's authenticator, or the admin's
    // 2FA policy (services/secondFactor.js). A remembered device skips it.
    const second = await beginSecondFactor(req, user);
    if (second.step === 'totp') {
      return res.json({ requiresTOTP: true, deviceTrustAvailable: second.deviceTrustAvailable });
    }
    if (second.step === 'email') {
      return res.json({
        requiresEmailOTP: true, emailHint: second.emailHint, deviceTrustAvailable: second.deviceTrustAvailable,
        ...(second.sendFailed ? { emailSendFailed: true } : {}),
      });
    }
    if (second.step === 'enroll') {
      return res.json({ requiresMFAEnrollment: true });
    }

    req.session.userId = user.id;
    req.session.username = user.username;
    req.session.isAdmin = user.is_admin;

    // Start IMAP connections for this user
    imapManager.connectAllForUser(user.id);

    logAuthEvent('login_success', { username: user.username, userId: user.id, ip: req.ip, success: true });
    res.locals.resetRateLimit?.();
    res.json({ user: { id: user.id, username: user.username, displayName: user.display_name, avatar: user.avatar, isAdmin: user.is_admin, totpEnabled: user.totp_enabled } });
  } catch {
    res.status(500).json({ error: 'Login failed' });
  }
});

// GET /api/auth/2fa/pending — the second step a pending sign-in is waiting for. The login page
// asks after a single sign-on, whose callback redirects there with ?oidc_mfa=1 instead of
// signing in (services/secondFactor.js). Password login gets the same answer from /login.
router.get('/2fa/pending', (req, res) => {
  const step = req.session.pendingSecondFactor;
  if (!req.session.pendingUserId || !step || Date.now() > (req.session.pendingTOTPExpiry || 0)) {
    return res.json({ step: null });
  }
  const prompt = req.session.pendingPrompt || {};
  res.json({
    step,
    deviceTrustAvailable: prompt.deviceTrustAvailable === true,
    ...(step === 'email' && prompt.emailHint ? { emailHint: prompt.emailHint } : {}),
    ...(step === 'email' && prompt.sendFailed ? { emailSendFailed: true } : {}),
  });
});

// Second step of login when 2FA is enabled
router.post('/2fa/challenge', authLimiter, async (req, res) => {
  const { code, rememberDevice } = req.body;
  if (!code) return res.status(400).json({ error: 'Code required' });

  // Only a sign-in waiting for the authenticator (services/secondFactor.js).
  const pending = pendingSignIn(req, 'totp');
  if (pending.error === 'expired') {
    delete req.session.pendingUserId;
    delete req.session.pendingTOTPExpiry;
    return res.status(400).json({ error: 'Authentication timed out. Please log in again.' });
  }
  if (pending.error) return res.status(400).json({ error: pending.error });

  // Per-user rate limit (5 attempts per 15 min) applied on top of the IP-based authLimiter.
  // Prevents brute-force via IP rotation during the pending TOTP window.
  const uid = pending.userId;
  const totpLimit = await rlConsume(`totp:${uid}`, 5, 15 * 60 * 1000);
  if (totpLimit.limited) {
    res.setHeader('Retry-After', Math.ceil(totpLimit.resetMs / 1000));
    return res.status(429).json({ error: 'Too many attempts. Please log in again.' });
  }

  const result = await query('SELECT * FROM users WHERE id = $1', [uid]);
  const user = result.rows[0];
  if (!user || !user.totp_enabled || !user.totp_secret) {
    logAuthEvent('totp_fail', { userId: uid, ip: req.ip, success: false });
    return res.status(401).json({ error: 'Authentication failed' });
  }

  const normalizedCode = String(code).replace(/\s/g, '');
  if (!authenticator.verify({ token: normalizedCode, secret: decrypt(user.totp_secret) })) {
    logAuthEvent('totp_fail', { username: user.username, userId: user.id, ip: req.ip, success: false });
    return res.status(401).json({ error: 'Invalid code' });
  }

  // Prevent replay attacks — TOTP codes are valid for ±30 s (1 period).
  // Store the consumed code for 90 s (one extra period) as a replay guard.
  const replayKey = `totp_used:${user.id}:${normalizedCode}`;
  const isFirstUse = await kv.set(replayKey, '1', { NX: true, EX: 90 });
  if (!isFirstUse) {
    logAuthEvent('totp_fail', { username: user.username, userId: user.id, ip: req.ip, success: false });
    return res.status(401).json({ error: 'Invalid code' });
  }

  // A new session ID before elevating from pending to fully authenticated
  await completePendingLogin(req, user);

  if (rememberDevice) {
    try { await createTrustedDevice(user.id, req, res); } catch (err) { console.error('createTrustedDevice failed:', err.message); }
  }

  imapManager.connectAllForUser(user.id);
  logAuthEvent('totp_success', { username: user.username, userId: user.id, ip: req.ip, success: true });
  res.locals.resetRateLimit?.();
  rlReset(`totp:${uid}`);
  res.json({ user: { id: user.id, username: user.username, displayName: user.display_name, avatar: user.avatar, isAdmin: user.is_admin, totpEnabled: user.totp_enabled } });
});

// POST /api/auth/2fa/send-email-otp — (re)send email OTP during pending login
router.post('/2fa/send-email-otp', authLimiter, async (req, res) => {
  // Only a sign-in whose second step is the emailed code: never one that needs the user's
  // authenticator, which an emailed code would otherwise replace (GHSA-v67x-j275-jpxj).
  const pending = pendingSignIn(req, 'email');
  if (pending.error === 'expired') {
    return res.status(400).json({ error: 'Authentication timed out. Please log in again.' });
  }
  if (pending.error) return res.status(400).json({ error: pending.error });

  const uid = pending.userId;
  const otpSend = await rlConsume(`otp-send:${uid}`, 3, 5 * 60 * 1000);
  if (otpSend.limited) {
    return res.status(429).json({ error: 'Too many code requests. Please wait before requesting another.' });
  }

  const userResult = await query('SELECT recovery_email FROM users WHERE id = $1', [uid]);
  const recoveryEmail = userResult.rows[0]?.recovery_email;
  if (!recoveryEmail) return res.status(400).json({ error: 'No recovery email configured' });

  try {
    await sendEmailOtpCode(uid, recoveryEmail);
    if (req.session.pendingPrompt) req.session.pendingPrompt.sendFailed = false;
    res.json({ ok: true, emailHint: maskEmail(recoveryEmail) });
  } catch (err) {
    console.error('Email OTP send failed:', err.message);
    res.status(503).json({ error: 'The sign-in code could not be sent. Try again later, or ask your administrator for a code.' });
  }
});

// POST /api/auth/2fa/verify-email-otp — verify email OTP code
router.post('/2fa/verify-email-otp', authLimiter, async (req, res) => {
  const { code, rememberDevice } = req.body;
  if (!code) return res.status(400).json({ error: 'Code required' });
  // Only a sign-in whose second step is the emailed code (see /2fa/send-email-otp).
  const pending = pendingSignIn(req, 'email');
  if (pending.error === 'expired') {
    delete req.session.pendingUserId;
    delete req.session.pendingTOTPExpiry;
    return res.status(400).json({ error: 'Authentication timed out. Please log in again.' });
  }
  if (pending.error) return res.status(400).json({ error: pending.error });

  const uid = pending.userId;
  // Reuse TOTP challenge bucket for verify attempts (5 per 15 min per user)
  const totpLimit = await rlConsume(`totp:${uid}`, 5, 15 * 60 * 1000);
  if (totpLimit.limited) {
    res.setHeader('Retry-After', Math.ceil(totpLimit.resetMs / 1000));
    return res.status(429).json({ error: 'Too many attempts. Please log in again.' });
  }

  const codeHash = crypto.createHash('sha256').update(String(code).trim()).digest('hex');
  const tokenResult = await query(
    `SELECT id FROM email_otp_tokens
     WHERE user_id = $1 AND code_hash = $2 AND used_at IS NULL AND expires_at > NOW()
     ORDER BY created_at DESC LIMIT 1`,
    [uid, codeHash]
  );
  if (!tokenResult.rows.length) {
    logAuthEvent('totp_fail', { userId: uid, ip: req.ip, success: false });
    return res.status(401).json({ error: 'Invalid or expired code' });
  }

  await query('UPDATE email_otp_tokens SET used_at = NOW() WHERE id = $1', [tokenResult.rows[0].id]);

  const userResult = await query('SELECT * FROM users WHERE id = $1', [uid]);
  const user = userResult.rows[0];
  if (!user) return res.status(401).json({ error: 'Authentication failed' });
  // An authenticator turned on since the code was sent wins: sign in with it instead.
  if (user.totp_enabled) {
    logAuthEvent('totp_fail', { username: user.username, userId: user.id, ip: req.ip, success: false });
    return res.status(401).json({ error: 'Authentication failed' });
  }

  await completePendingLogin(req, user);

  if (rememberDevice) {
    try { await createTrustedDevice(user.id, req, res); } catch (err) { console.error('createTrustedDevice failed:', err.message); }
  }

  imapManager.connectAllForUser(user.id);
  logAuthEvent('totp_success', { username: user.username, userId: user.id, ip: req.ip, success: true });
  res.locals.resetRateLimit?.();
  rlReset(`totp:${uid}`);
  res.json({ user: { id: user.id, username: user.username, displayName: user.display_name, avatar: user.avatar, isAdmin: user.is_admin, totpEnabled: user.totp_enabled } });
});

// GET /api/auth/2fa/enrollment/setup — generate TOTP QR for forced enrollment
router.get('/2fa/enrollment/setup', async (req, res) => {
  const pending = pendingSignIn(req, 'enroll');
  if (pending.error === 'expired') {
    return res.status(400).json({ error: 'Session expired. Please log in again.' });
  }
  if (pending.error) return res.status(400).json({ error: pending.error });

  const userResult = await query('SELECT username FROM users WHERE id = $1', [pending.userId]);
  const username = userResult.rows[0]?.username || 'user';

  const secret = authenticator.generateSecret(20);
  const otpauthUrl = authenticator.keyuri(username, 'MailFlow', secret);
  const qrCode = await QRCode.toDataURL(otpauthUrl);

  req.session.pendingTOTPSecret = secret;
  req.session.pendingTOTPSetupExpiry = Date.now() + 10 * 60 * 1000;

  res.json({ secret, qrCode });
});

// POST /api/auth/2fa/enrollment/enable — verify TOTP and complete forced enrollment
router.post('/2fa/enrollment/enable', authLimiter, async (req, res) => {
  const { code } = req.body;
  if (!code) return res.status(400).json({ error: 'Code required' });
  const pending = pendingSignIn(req, 'enroll');
  if (pending.error === 'expired') {
    return res.status(400).json({ error: 'Session expired. Please log in again.' });
  }
  if (pending.error) return res.status(400).json({ error: pending.error });
  const now = Date.now();
  if (!req.session.pendingTOTPSecret || now > (req.session.pendingTOTPSetupExpiry || 0)) {
    return res.status(400).json({ error: 'Setup session expired. Start over.' });
  }

  const uid = pending.userId;
  const totpLimit = await rlConsume(`totp:${uid}`, 5, 15 * 60 * 1000);
  if (totpLimit.limited) {
    res.setHeader('Retry-After', Math.ceil(totpLimit.resetMs / 1000));
    return res.status(429).json({ error: 'Too many attempts. Please log in again.' });
  }

  const secret = req.session.pendingTOTPSecret;
  if (!authenticator.verify({ token: String(code).replace(/\s/g, ''), secret })) {
    return res.status(400).json({ error: 'Invalid code — check your device clock and try again.' });
  }

  // Only while the account still has no authenticator: one the owner turned on since this
  // sign-in started is never replaced by a pending one's.
  const enrolled = await query(
    'UPDATE users SET totp_secret = $1, totp_enabled = true WHERE id = $2 AND totp_enabled = false RETURNING id',
    [encrypt(secret), uid]
  );
  if (!enrolled.rows.length) {
    logAuthEvent('totp_fail', { userId: uid, ip: req.ip, success: false });
    return res.status(401).json({ error: 'Authentication failed' });
  }

  const userResult = await query('SELECT * FROM users WHERE id = $1', [uid]);
  const user = userResult.rows[0];
  if (!user) return res.status(401).json({ error: 'Authentication failed' });

  await completePendingLogin(req, user);

  imapManager.connectAllForUser(user.id);
  logAuthEvent('totp_success', { username: user.username, userId: user.id, ip: req.ip, success: true });
  res.locals.resetRateLimit?.();
  rlReset(`totp:${uid}`);
  res.json({ user: { id: user.id, username: user.username, displayName: user.display_name, avatar: user.avatar, isAdmin: user.is_admin, totpEnabled: true } });
});

router.post('/logout', async (req, res) => {
  const userId = req.session.userId;
  const sessionId = req.sessionID;
  const oidcProviderId = req.session.oidcProviderId;
  const oidcIdToken = req.session.oidcIdToken;
  const rawCookies = req.headers.cookie || '';
  const deviceToken = rawCookies.split(';').map(c => c.trim()).find(c => c.startsWith('mf_td='))?.slice(6);

  // Delete the trusted device record from DB before destroying the session
  if (userId && deviceToken) {
    const tokenHash = crypto.createHash('sha256').update(deviceToken).digest('hex');
    query('DELETE FROM trusted_devices WHERE user_id = $1 AND token_hash = $2', [userId, tokenHash])
      .catch(err => console.error('logout: failed to delete trusted device:', err.message));
  }

  // A composer kept across the lock screen belongs to this session only.
  clearSessionStashes(sessionId).catch(err => console.error('logout: failed to delete compose stash:', err.message));

  // A push subscription belongs to the user, not the session, so without this the
  // signed-out user's new-mail notifications keep arriving on this device. Only this
  // browser's endpoint goes; the user's other devices keep theirs.
  const pushEndpoint = req.body?.pushEndpoint;
  if (userId && pushEndpoint && typeof pushEndpoint === 'string') {
    query('DELETE FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2', [userId, pushEndpoint])
      .catch(err => console.error('logout: failed to delete push subscription:', err.message));
  }

  // If this session signed in via an OIDC provider with RP-initiated logout enabled,
  // build the end-session URL (using the still-present id_token) before destroying the
  // session. buildEndSessionUrl never throws and returns null when it does not apply, so
  // local logout always proceeds. The frontend redirects to this URL if present.
  const endSessionUrl = await buildEndSessionUrl({ providerId: oidcProviderId, idToken: oidcIdToken });

  req.session.destroy((err) => {
    if (err) console.error('Session destroy error:', err.message);
    if (userId) imapManager.closeSockets(userId, { sessionId });
    const cookieOpts = { path: '/', sameSite: 'lax', secure: req.secure };
    res.clearCookie('connect.sid', cookieOpts);
    res.clearCookie('mf_td', { ...cookieOpts, httpOnly: true });
    res.json({ ok: true, endSessionUrl });
  });
  if (userId) imapManager.disconnectUser(userId);
});

export async function getMe(req, res) {
  if (!req.session.userId) return res.status(401).json({ error: 'Not authenticated' });
  const result = await query('SELECT id, username, display_name, avatar, is_admin, totp_enabled, password_hash, lock_pin_hash FROM users WHERE id = $1', [req.session.userId]);
  const user = result.rows[0];
  if (!user) return res.status(401).json({ error: 'Not authenticated' });
  // /me is what every app start calls, and it sits outside requireAuth, which records the rest.
  touchLastSeen(user.id);
  req.session.isAdmin = user.is_admin;
  res.json({ user: { id: user.id, username: user.username, displayName: user.display_name, avatar: user.avatar, isAdmin: user.is_admin, totpEnabled: user.totp_enabled, hasPassword: !!user.password_hash, hasLockPin: !!user.lock_pin_hash, locked: !!req.session.locked } });
}
router.get('/me', getMe);

// ── Screen-lock PIN (#235) ──────────────────────────────────────────────────
// A dedicated PIN (not the account password / SSO) gates a server-enforced privacy
// lock. Locking sets req.session.locked; the lock middleware in index.js then 423s
// every API call except unlock/logout/me until the PIN is verified.
const LOCK_PIN_RE = /^\d{4,6}$/;
const MAX_UNLOCK_FAILS = 5;
const LOCK_FAIL_WINDOW_MS = 15 * 60 * 1000;

router.post('/lock', async (req, res) => {
  if (!req.session.userId) return res.status(401).json({ error: 'Not authenticated' });
  req.session.locked = true;
  // Saved before the sockets close, so one that reconnects straight away is refused as locked.
  await new Promise((resolve, reject) => req.session.save(err => err ? reject(err) : resolve()));
  imapManager.closeSockets(req.session.userId, { sessionId: req.sessionID, reason: 'Locked' });
  res.json({ ok: true });
});

// The failed-attempt counter is an ATOMIC database counter (rlConsume), not a mutable
// session field: express-session has no per-request locking, so concurrent guesses
// would race past a session-object cap. Only FAILURES are counted (keyed per user), so
// a correct PIN is never throttled — which also avoids the per-IP authLimiter pitfall
// of blocking a correct PIN after intentional failures.
router.post('/unlock', async (req, res) => {
  if (!req.session.userId) return res.status(401).json({ error: 'Not authenticated' });
  const pin = String(req.body?.pin ?? '');
  if (!pin) return res.status(400).json({ error: 'PIN required' });
  const result = await query('SELECT lock_pin_hash FROM users WHERE id = $1', [req.session.userId]);
  const user = result.rows[0];
  if (!user || !user.lock_pin_hash) return res.status(400).json({ error: 'No lock PIN set for this account' });
  const failKey = `unlock:${req.session.userId}`;
  const ok = await bcrypt.compare(pin, user.lock_pin_hash);
  if (!ok) {
    // limited === true on the MAX_UNLOCK_FAILS-th failure within the window.
    const { limited } = await rlConsume(failKey, MAX_UNLOCK_FAILS - 1, LOCK_FAIL_WINDOW_MS);
    if (limited) {
      await rlReset(failKey);
      // Sign out entirely so re-entry requires full re-auth (password / SSO).
      return req.session.destroy(() => res.status(401).json({ error: 'Too many attempts', signedOut: true }));
    }
    return res.status(401).json({ error: 'Incorrect PIN' });
  }
  await rlReset(failKey);
  req.session.locked = false;
  res.json({ ok: true });
});

// The composer open when the screen locked (services/lockComposeStash.js). PUT is allowed while
// locked (middleware/screenLock.js) and only writes; GET goes through the lock gate, so the
// state comes back only after the PIN is verified, not to a page shown a forged unlock answer.
router.put('/compose-stash', async (req, res) => {
  if (!req.session.userId) return res.status(401).json({ error: 'Not authenticated' });
  const { token, data } = req.body || {};
  if (typeof token !== 'string' || !STASH_TOKEN_RE.test(token)) return res.status(400).json({ error: 'Invalid token' });
  if (data !== null && (typeof data !== 'object' || Array.isArray(data))) return res.status(400).json({ error: 'Invalid data' });
  await putStash({ sessionId: req.sessionID, userId: req.session.userId, token, data });
  res.json({ ok: true });
});

router.get('/compose-stash/:token', async (req, res) => {
  if (!req.session.userId) return res.status(401).json({ error: 'Not authenticated' });
  const { token } = req.params;
  if (!STASH_TOKEN_RE.test(token)) return res.status(400).json({ error: 'Invalid token' });
  const result = await takeStash({ sessionId: req.sessionID, userId: req.session.userId, token });
  if (!result.found) return res.status(404).json({ error: 'Not found' });
  res.json({ data: result.data });
});

router.post('/lock-pin', async (req, res) => {
  if (!req.session.userId) return res.status(401).json({ error: 'Not authenticated' });
  const pin = String(req.body?.pin ?? '');
  if (!LOCK_PIN_RE.test(pin)) return res.status(400).json({ error: 'PIN must be 4 to 6 digits' });
  const result = await query('SELECT lock_pin_hash FROM users WHERE id = $1', [req.session.userId]);
  const existing = result.rows[0]?.lock_pin_hash;
  if (existing) {
    // Changing an existing PIN requires the current one.
    const currentPin = String(req.body?.currentPin ?? '');
    if (!currentPin || !(await bcrypt.compare(currentPin, existing))) {
      return res.status(403).json({ error: 'Current PIN is incorrect' });
    }
  }
  const hash = await bcrypt.hash(pin, 10);
  await query('UPDATE users SET lock_pin_hash = $1 WHERE id = $2', [hash, req.session.userId]);
  res.json({ ok: true });
});

router.delete('/lock-pin', async (req, res) => {
  if (!req.session.userId) return res.status(401).json({ error: 'Not authenticated' });
  const result = await query('SELECT lock_pin_hash FROM users WHERE id = $1', [req.session.userId]);
  const existing = result.rows[0]?.lock_pin_hash;
  if (!existing) return res.json({ ok: true });
  const currentPin = String(req.body?.currentPin ?? '');
  if (!currentPin || !(await bcrypt.compare(currentPin, existing))) {
    return res.status(403).json({ error: 'Current PIN is incorrect' });
  }
  await query('UPDATE users SET lock_pin_hash = NULL WHERE id = $1', [req.session.userId]);
  res.json({ ok: true });
});

// A signed-in user changes their own password (#816); until now only an admin, or a reset link sent
// by system email, could. The current password is required: a session alone, perhaps one left
// open on a shared computer, must not be able to set one its holder does not know. The route sits
// behind the sign-in rate limit, so the session cannot be used to guess the current password.
// Every other session ends, and trusted devices and pending reset links and email codes go, as with
// a reset. API tokens and linked sign-in providers stay: this is also the routine change, and the
// Security tab lists both for anyone who wants them gone. An account without a password (single
// sign-on only) has none to change. Exported for auth.changePassword.test.js.
export async function changeOwnPassword(req, res) {
  const userId = req.session?.userId;
  if (!userId) return res.status(401).json({ error: 'Not authenticated' });
  const { currentPassword, newPassword } = req.body ?? {};
  if (typeof currentPassword !== 'string' || !currentPassword) {
    return res.status(400).json({ error: 'Current password required', code: 'current_required' });
  }
  const problem = passwordProblem(newPassword);
  if (problem) return res.status(400).json({ error: problem, code: 'weak_password' });

  const { rows: [user] } = await query('SELECT username, password_hash FROM users WHERE id = $1', [userId]);
  if (!user) return res.status(401).json({ error: 'Not authenticated' });
  if (!user.password_hash) {
    return res.status(400).json({ error: 'This account signs in with single sign-on and has no password to change', code: 'no_password' });
  }
  if (!(await bcrypt.compare(currentPassword, user.password_hash))) {
    logAuthEvent('password_change_fail', { username: user.username, userId, ip: req.ip, success: false });
    return res.status(403).json({ error: 'Current password is incorrect', code: 'wrong_password' });
  }

  const hash = await bcrypt.hash(newPassword, 12);
  await withTransaction(async client => {
    await client.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [userId]);
    await client.query('UPDATE users SET password_hash = $1 WHERE id = $2', [hash, userId]);
    await client.query('DELETE FROM trusted_devices WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM password_reset_tokens WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM email_otp_tokens WHERE user_id = $1', [userId]);
  });
  // After the commit, so a rolled-back change leaves the other sessions alone.
  await destroyUserSessions(userId, { exceptSessionId: req.sessionID });
  logAuthEvent('password_changed', { username: user.username, userId, ip: req.ip, success: true });
  res.locals.resetRateLimit?.();
  res.json({ ok: true });
}
router.post('/change-password', authLimiter, changeOwnPassword);

router.patch('/profile', async (req, res) => {
  if (!req.session.userId) return res.status(401).json({ error: 'Not authenticated' });
  const { displayName } = req.body;
  if (displayName === undefined) return res.status(400).json({ error: 'Nothing to update' });
  const trimmed = String(displayName).trim().slice(0, 100);
  await query('UPDATE users SET display_name = $1 WHERE id = $2', [trimmed || null, req.session.userId]);
  res.json({ ok: true, displayName: trimmed || null });
});

router.post('/avatar', async (req, res) => {
  if (!req.session.userId) return res.status(401).json({ error: 'Not authenticated' });
  const { avatar } = req.body;
  if (!avatar || typeof avatar !== 'string') return res.status(400).json({ error: 'Invalid avatar' });
  if (!/^data:image\/(jpeg|png|gif|webp);base64,/.test(avatar)) {
    return res.status(400).json({ error: 'Invalid image format' });
  }
  if (avatar.length > 512 * 1024) return res.status(400).json({ error: 'Image too large' });
  await query('UPDATE users SET avatar = $1 WHERE id = $2', [avatar, req.session.userId]);
  res.json({ ok: true });
});

router.delete('/avatar', async (req, res) => {
  if (!req.session.userId) return res.status(401).json({ error: 'Not authenticated' });
  await query('UPDATE users SET avatar = NULL WHERE id = $1', [req.session.userId]);
  res.json({ ok: true });
});

// Public endpoint: check registration and auth settings (used by login page)
router.get('/registration-status', async (req, res) => {
  const result = await query(
    "SELECT key, value FROM system_settings WHERE key IN ('registration_open', 'internal_auth_disabled')"
  );
  const map = {};
  for (const row of result.rows) map[row.key] = row.value;
  res.json({
    open: map.registration_open === 'true',
    internalAuthDisabled: map.internal_auth_disabled === 'true',
  });
});

// Public endpoint: validate an invite token before showing the registration form
router.get('/invite/:token', async (req, res) => {
  const result = await query(
    `SELECT email, expires_at FROM invites
     WHERE token = $1 AND used_at IS NULL AND expires_at > NOW()`,
    [req.params.token]
  );
  if (!result.rows.length) return res.status(404).json({ error: 'Invalid or expired invite' });
  res.json({ valid: true, email: result.rows[0].email });
});

router.get('/preferences', async (req, res) => {
  if (!req.session.userId) return res.status(401).json({ error: 'Not authenticated' });
  const [userResult, cssResult] = await Promise.all([
    query('SELECT preferences FROM users WHERE id = $1', [req.session.userId]),
    query("SELECT value FROM system_settings WHERE key = 'custom_css'"),
  ]);
  const prefs = userResult.rows[0]?.preferences || {};
  const customCss = cssResult.rows[0]?.value;
  if (customCss) prefs.customCss = customCss;
  // What "default" means for the sign-in length choice, which the server's .env decides.
  prefs.sessionDaysDefault = DEFAULT_SESSION_DAYS;
  res.json(prefs);
});

// Each folder's list order (#528, #196): { "<accountId or all>:<folder>": { sort, dir, starredFirst } }.
// The client sends the whole map, as it does favorite folders. A folder at the default order (date,
// newest first, starred not on top) is left out. Returns the JSON to store, or undefined to refuse.
const LIST_SORT_KEY = /^(all|[0-9a-fA-F-]{36}):.{1,500}$/s;
export function sanitizeListSort(listSort) {
  if (typeof listSort !== 'object' || Array.isArray(listSort)) return undefined;
  const entries = Object.entries(listSort);
  if (entries.length > 500) return undefined;
  const clean = {};
  for (const [key, value] of entries) {
    if (!LIST_SORT_KEY.test(key) || typeof value !== 'object' || value === null) return undefined;
    const { sort = 'date', dir = 'desc', starredFirst = false } = value;
    if (!['date', 'from', 'subject'].includes(sort) || !['asc', 'desc'].includes(dir)
      || typeof starredFirst !== 'boolean') return undefined;
    if (sort === 'date' && dir === 'desc' && !starredFirst) continue;
    clean[key] = { sort, dir, starredFirst };
  }
  return JSON.stringify(clean);
}

export async function patchPreferences(req, res) {
  if (!req.session.userId) return res.status(401).json({ error: 'Not authenticated' });
  const { theme, font, layout, notificationSound, pageSize, scrollMode, syncInterval,
          blockRemoteImages, imageWhitelist, shortcuts, hiddenFolders, language,
          threadedView, plaintextEmail, hoverQuickActions, swipeActions,
          expandedAccounts, collapsedFolders, favoriteFolders, recentFolders, fontSize,
          showAppBadge, showFaviconBadge, replyDefault, sidebarWidth,
          categorizationEnabled, markReadBehavior, markReadDelay, aiActions,
          autoLockMinutes, showMobileAvatars, gravatarAvatars, folderSyncInterval,
          folderOrder, senderFavicons, showMessagePreviews, defaultSender,
          conversationMode, hoverActionSet, autoOpenReplyDrafts, afterRemove, darkEmailBodies, listSort,
          timeFormat, sessionDays, autosaveDrafts, undoSendSeconds, quoteStyle } = req.body;
  if (autosaveDrafts !== undefined && typeof autosaveDrafts !== 'boolean') {
    return res.status(400).json({ error: 'autosaveDrafts must be a boolean' });
  }
  if (autoOpenReplyDrafts !== undefined && typeof autoOpenReplyDrafts !== 'boolean') {
    return res.status(400).json({ error: 'autoOpenReplyDrafts must be a boolean' });
  }
  if (darkEmailBodies !== undefined && typeof darkEmailBodies !== 'boolean') {
    return res.status(400).json({ error: 'darkEmailBodies must be a boolean' });
  }
  // GTD content and generic right-sidebar layout preferences are independent flat
  // top-level keys with separate allow-lists. gtdEnabled is intentionally NOT a user
  // preference — it lives per-account in email_accounts.gtd_enabled.
  const { gtdCollapsedSections, gtdPetSlug } = sanitizeGtdPrefs(req.body);
  const { rightSidebarWidth, rightSidebarHidden } = sanitizeRightSidebarPrefs(req.body);
  const gtdCollapsedSectionsJson = gtdCollapsedSections != null ? JSON.stringify(gtdCollapsedSections) : null;
  // JSONB fields must be serialised to strings for the ::jsonb cast
  const imageWhitelistJson    = imageWhitelist    != null ? JSON.stringify(imageWhitelist)    : null;
  const shortcutsJson         = shortcuts         != null ? JSON.stringify(shortcuts)         : null;
  const hiddenFoldersJson     = hiddenFolders     != null ? JSON.stringify(hiddenFolders)     : null;
  const swipeActionsJson      = swipeActions      != null ? JSON.stringify(swipeActions)      : null;
  const expandedAccountsJson  = expandedAccounts  != null ? JSON.stringify(expandedAccounts)  : null;
  const collapsedFoldersJson  = collapsedFolders  != null ? JSON.stringify(collapsedFolders)  : null;
  const favoriteFoldersJson   = favoriteFolders   != null ? JSON.stringify(favoriteFolders)   : null;
  const recentFoldersJson     = recentFolders     != null ? JSON.stringify(recentFolders)     : null;
  const folderOrderJson       = folderOrder       != null ? JSON.stringify(folderOrder)       : null;
  const fontSizeVal           = fontSize          != null ? String(fontSize)                  : null;
  const replyDefaultVal       = (replyDefault === 'reply' || replyDefault === 'replyAll') ? replyDefault : null;
  const sidebarWidthVal       = (() => { const n = parseInt(sidebarWidth); return (n >= 160 && n <= 400) ? String(n) : null; })();
  const markReadBehaviorVal   = ['immediate', 'delay', 'manual'].includes(markReadBehavior) ? markReadBehavior : null;
  // What the reading pane opens when the open message leaves the list (#572).
  const afterRemoveVal        = ['next', 'previous', 'list'].includes(afterRemove) ? afterRemove : null;
  const markReadDelayVal      = (() => { const n = parseInt(markReadDelay); return (n >= 1 && n <= 10) ? String(n) : null; })();
  const autoLockMinutesVal    = [0, 1, 5, 15, 30].includes(Number(autoLockMinutes)) ? String(Number(autoLockMinutes)) : null;
  // Folder-structure sync cadence in seconds; 0 = never.
  const folderSyncIntervalVal = folderSyncInterval != null && [0, 900, 1800, 3600].includes(Number(folderSyncInterval)) ? String(Number(folderSyncInterval)) : null;
  // User-defined AI actions: bound the array and each field so the JSONB can't grow unbounded.
  const aiActionsJson = (() => {
    if (!Array.isArray(aiActions)) return null;
    const clean = aiActions.slice(0, 30).map(a => ({
      id:     String(a?.id     ?? '').slice(0, 64),
      label:  String(a?.label  ?? '').slice(0, 60),
      prompt: String(a?.prompt ?? '').slice(0, 2000),
    })).filter(a => a.id && a.label && a.prompt);
    return JSON.stringify(clean);
  })();
  // Default sender for composes with no account context (#417). Stored as a From selector
  // value: 'account:<uuid>' or 'alias:<uuid>:<uuid>'. '' is meaningful and clears it, so it
  // is preserved rather than treated as absent. Anything else is rejected outright instead
  // of being written and silently ignored later.
  const defaultSenderVal = (() => {
    if (defaultSender == null) return null;          // key not sent: leave as-is
    if (typeof defaultSender !== 'string') return undefined;  // sentinel: reject
    const v = defaultSender.trim();
    if (v === '') return '';
    if (/^account:[0-9a-fA-F-]{36}$/.test(v)) return v;
    if (/^alias:[0-9a-fA-F-]{36}:[0-9a-fA-F-]{36}$/.test(v)) return v;
    return undefined;
  })();
  if (defaultSenderVal === undefined) {
    return res.status(400).json({ error: 'defaultSender must be "", "account:<id>" or "alias:<id>:<accountId>"' });
  }

  const hasSenderFavicons = Object.prototype.hasOwnProperty.call(req.body, 'senderFavicons');
  if (hasSenderFavicons && typeof senderFavicons !== 'boolean') {
    return res.status(400).json({ error: 'senderFavicons must be a boolean' });
  }
  const senderFaviconsVal = hasSenderFavicons ? senderFavicons : null;
  // Only the three known modes are stored; anything else is ignored rather than persisted.
  const conversationModeVal = ['off', 'list', 'pane'].includes(conversationMode) ? conversationMode : null;
  // Time format (#758): 'auto' follows the language, '12' / '24' force a clock. Same rule.
  const timeFormatVal = ['auto', '12', '24'].includes(timeFormat) ? timeFormat : null;
  const quoteStyleVal = quoteStyle === undefined ? null
    : ['indented', 'outlook'].includes(quoteStyle) ? quoteStyle : undefined;
  if (quoteStyleVal === undefined) {
    return res.status(400).json({ error: 'quoteStyle must be "indented" or "outlook"' });
  }
  // How long a sign-in lasts without use (D#400): a choice from SESSION_DAY_CHOICES, or 0 for the
  // server default. Anything else is ignored, as for the other choices above.
  const sessionDaysVal = sessionDays !== undefined ? parseSessionDays(sessionDays) : null;
  // Undo Send delay (#769): 0 (Off) sends straight away, otherwise 5/10/20/30 seconds.
  // 0 is meaningful, so the check is an includes() on the number, not a truthiness test.
  const undoSendSecondsVal = undoSendSeconds != null && [0, 5, 10, 20, 30].includes(Number(undoSendSeconds))
    ? String(Number(undoSendSeconds)) : null;
  // #440: which hover quick actions the message list shows. Same vocabulary and canonical
  // order as frontend/src/utils/hoverActions.js; unknown keys are dropped rather than stored.
  const HOVER_ACTION_KEYS = ['markRead', 'star', 'archive', 'snooze', 'delete', 'move'];
  const hoverActionSetJson = Array.isArray(hoverActionSet)
    ? JSON.stringify(HOVER_ACTION_KEYS.filter(k => hoverActionSet.includes(k)))
    : null;
  const listSortJson = listSort != null ? sanitizeListSort(listSort) : null;
  if (listSortJson === undefined) {
    return res.status(400).json({ error: 'listSort must map "<accountId|all>:<folder>" to { sort, dir, starredFirst }' });
  }

  await query(`
    UPDATE users
    SET preferences = preferences
      || CASE WHEN $2::text IS NOT NULL THEN jsonb_build_object('theme',  $2::text) ELSE '{}'::jsonb END
      || CASE WHEN $3::text IS NOT NULL THEN jsonb_build_object('font',   $3::text) ELSE '{}'::jsonb END
      || CASE WHEN $4::text IS NOT NULL THEN jsonb_build_object('layout', $4::text) ELSE '{}'::jsonb END
      || CASE WHEN $5::text IS NOT NULL THEN jsonb_build_object('notificationSound', $5::text) ELSE '{}'::jsonb END
      || CASE WHEN $6::text IS NOT NULL THEN jsonb_build_object('pageSize', $6::text) ELSE '{}'::jsonb END
      || CASE WHEN $7::text IS NOT NULL THEN jsonb_build_object('scrollMode', $7::text) ELSE '{}'::jsonb END
      || CASE WHEN $8::text IS NOT NULL THEN jsonb_build_object('syncInterval', $8::text) ELSE '{}'::jsonb END
      || CASE WHEN $9::boolean IS NOT NULL THEN jsonb_build_object('blockRemoteImages', $9::boolean) ELSE '{}'::jsonb END
      || CASE WHEN $10::jsonb IS NOT NULL THEN jsonb_build_object('imageWhitelist', $10::jsonb) ELSE '{}'::jsonb END
      || CASE WHEN $11::jsonb IS NOT NULL THEN jsonb_build_object('shortcuts', $11::jsonb) ELSE '{}'::jsonb END
      || CASE WHEN $12::jsonb IS NOT NULL THEN jsonb_build_object('hiddenFolders', $12::jsonb) ELSE '{}'::jsonb END
      || CASE WHEN $13::text IS NOT NULL THEN jsonb_build_object('language', $13::text) ELSE '{}'::jsonb END
      || CASE WHEN $14::boolean IS NOT NULL THEN jsonb_build_object('threadedView', $14::boolean) ELSE '{}'::jsonb END
      || CASE WHEN $15::boolean IS NOT NULL THEN jsonb_build_object('plaintextEmail', $15::boolean) ELSE '{}'::jsonb END
      || CASE WHEN $16::boolean IS NOT NULL THEN jsonb_build_object('hoverQuickActions', $16::boolean) ELSE '{}'::jsonb END
      || CASE WHEN $17::jsonb IS NOT NULL THEN jsonb_build_object('swipeActions', $17::jsonb) ELSE '{}'::jsonb END
      || CASE WHEN $18::jsonb IS NOT NULL THEN jsonb_build_object('expandedAccounts', $18::jsonb) ELSE '{}'::jsonb END
      || CASE WHEN $19::jsonb IS NOT NULL THEN jsonb_build_object('collapsedFolders', $19::jsonb) ELSE '{}'::jsonb END
      || CASE WHEN $20::jsonb IS NOT NULL THEN jsonb_build_object('favoriteFolders', $20::jsonb) ELSE '{}'::jsonb END
      || CASE WHEN $21::jsonb IS NOT NULL THEN jsonb_build_object('recentFolders', $21::jsonb) ELSE '{}'::jsonb END
      || CASE WHEN $22::text IS NOT NULL THEN jsonb_build_object('fontSize', $22::text) ELSE '{}'::jsonb END
      || CASE WHEN $23::boolean IS NOT NULL THEN jsonb_build_object('showAppBadge', $23::boolean) ELSE '{}'::jsonb END
      || CASE WHEN $24::boolean IS NOT NULL THEN jsonb_build_object('showFaviconBadge', $24::boolean) ELSE '{}'::jsonb END
      || CASE WHEN $25::text IS NOT NULL THEN jsonb_build_object('replyDefault', $25::text) ELSE '{}'::jsonb END
      || CASE WHEN $26::text IS NOT NULL THEN jsonb_build_object('sidebarWidth', $26::text) ELSE '{}'::jsonb END
      || CASE WHEN $27::boolean IS NOT NULL THEN jsonb_build_object('categorizationEnabled', $27::boolean) ELSE '{}'::jsonb END
      || CASE WHEN $28::text IS NOT NULL THEN jsonb_build_object('markReadBehavior', $28::text) ELSE '{}'::jsonb END
      || CASE WHEN $29::text IS NOT NULL THEN jsonb_build_object('markReadDelay', $29::text) ELSE '{}'::jsonb END
      || CASE WHEN $30::jsonb IS NOT NULL THEN jsonb_build_object('aiActions', $30::jsonb) ELSE '{}'::jsonb END
      || CASE WHEN $31::int IS NOT NULL THEN jsonb_build_object('rightSidebarWidth', $31::int) ELSE '{}'::jsonb END
      || CASE WHEN $32::boolean IS NOT NULL THEN jsonb_build_object('rightSidebarHidden', $32::boolean) ELSE '{}'::jsonb END
      || CASE WHEN $33::jsonb IS NOT NULL THEN jsonb_build_object('gtdCollapsedSections', $33::jsonb) ELSE '{}'::jsonb END
      || CASE WHEN $34::text IS NOT NULL THEN jsonb_build_object('gtdPetSlug', $34::text) ELSE '{}'::jsonb END
      || CASE WHEN $35::text IS NOT NULL THEN jsonb_build_object('autoLockMinutes', $35::text) ELSE '{}'::jsonb END
      || CASE WHEN $36::boolean IS NOT NULL THEN jsonb_build_object('showMobileAvatars', $36::boolean) ELSE '{}'::jsonb END
      || CASE WHEN $37::boolean IS NOT NULL THEN jsonb_build_object('gravatarAvatars', $37::boolean) ELSE '{}'::jsonb END
      || CASE WHEN $38::text IS NOT NULL THEN jsonb_build_object('folderSyncInterval', $38::text) ELSE '{}'::jsonb END
      || CASE WHEN $39::jsonb IS NOT NULL THEN jsonb_build_object('folderOrder', $39::jsonb) ELSE '{}'::jsonb END
      || CASE WHEN $40::boolean IS NOT NULL THEN jsonb_build_object('senderFavicons', $40::boolean) ELSE '{}'::jsonb END
      || CASE WHEN $41::boolean IS NOT NULL THEN jsonb_build_object('showMessagePreviews', $41::boolean) ELSE '{}'::jsonb END
      || CASE WHEN $42::text IS NOT NULL THEN jsonb_build_object('defaultSender', $42::text) ELSE '{}'::jsonb END
      || CASE WHEN $43::text IS NOT NULL THEN jsonb_build_object('conversationMode', $43::text) ELSE '{}'::jsonb END
      || CASE WHEN $44::jsonb IS NOT NULL THEN jsonb_build_object('hoverActionSet', $44::jsonb) ELSE '{}'::jsonb END
      || CASE WHEN $45::boolean IS NOT NULL THEN jsonb_build_object('autoOpenReplyDrafts', $45::boolean) ELSE '{}'::jsonb END
      || CASE WHEN $46::text IS NOT NULL THEN jsonb_build_object('afterRemove', $46::text) ELSE '{}'::jsonb END
      || CASE WHEN $47::boolean IS NOT NULL THEN jsonb_build_object('darkEmailBodies', $47::boolean) ELSE '{}'::jsonb END
      || CASE WHEN $48::jsonb IS NOT NULL THEN jsonb_build_object('listSort', $48::jsonb) ELSE '{}'::jsonb END
      || CASE WHEN $49::text IS NOT NULL THEN jsonb_build_object('timeFormat', $49::text) ELSE '{}'::jsonb END
      || CASE WHEN $50::int IS NOT NULL THEN jsonb_build_object('sessionDays', $50::int) ELSE '{}'::jsonb END
      || CASE WHEN $51::boolean IS NOT NULL THEN jsonb_build_object('autosaveDrafts', $51::boolean) ELSE '{}'::jsonb END
      || CASE WHEN $52::text IS NOT NULL THEN jsonb_build_object('undoSendSeconds', $52::text) ELSE '{}'::jsonb END
      || CASE WHEN $53::text IS NOT NULL THEN jsonb_build_object('quoteStyle', $53::text) ELSE '{}'::jsonb END
    WHERE id = $1
  `, [req.session.userId, theme ?? null, font ?? null, layout ?? null, notificationSound ?? null,
      pageSize ?? null, scrollMode ?? null, syncInterval ?? null,
      blockRemoteImages ?? null, imageWhitelistJson, shortcutsJson, hiddenFoldersJson,
      language ?? null, threadedView ?? null, plaintextEmail ?? null, hoverQuickActions ?? null,
      swipeActionsJson, expandedAccountsJson, collapsedFoldersJson, favoriteFoldersJson, recentFoldersJson, fontSizeVal,
      showAppBadge ?? null, showFaviconBadge ?? null, replyDefaultVal, sidebarWidthVal,
      categorizationEnabled ?? null, markReadBehaviorVal, markReadDelayVal, aiActionsJson,
      rightSidebarWidth, rightSidebarHidden, gtdCollapsedSectionsJson, gtdPetSlug, autoLockMinutesVal,
      showMobileAvatars ?? null, gravatarAvatars ?? null, folderSyncIntervalVal, folderOrderJson, senderFaviconsVal,
      showMessagePreviews ?? null, defaultSenderVal, conversationModeVal, hoverActionSetJson, autoOpenReplyDrafts ?? null,
      afterRemoveVal, darkEmailBodies ?? null, listSortJson, timeFormatVal, sessionDaysVal, autosaveDrafts ?? null,
      undoSendSecondsVal, quoteStyleVal]);

  if (sessionDaysVal != null) {
    rememberSessionDays(req.session.userId, sessionDaysVal);
    // This response already carries the new lifetime; other devices follow on their next request.
    if (req.session.cookie && !req.apiToken) req.session.cookie.maxAge = sessionLifetimeMs(sessionDaysVal);
  }

  if (syncInterval != null) {
    const ms = parseInt(syncInterval) * 1000;
    if (ms >= 15000 && ms <= 120000) {
      imapManager.updateSyncIntervalForUser(req.session.userId, ms).catch(console.error);
    }
  }
  if (folderSyncIntervalVal != null) {
    imapManager.updateFolderSyncIntervalForUser(req.session.userId, parseInt(folderSyncIntervalVal) * 1000);
  }
  if (categorizationEnabled != null) {
    invalidateGlobalCategorizationCache(req.session.userId);
  }

  res.json({ ok: true });
}

router.patch('/preferences', patchPreferences);

// Atomically appends a single address or domain to the image whitelist.
// Using a single UPDATE with a subquery avoids the read-modify-write race
// that affects concurrent saves via PATCH /preferences.
router.post('/preferences/whitelist-add', async (req, res) => {
  if (!req.session.userId) return res.status(401).json({ error: 'Not authenticated' });
  const { type, value } = req.body;
  if ((type !== 'address' && type !== 'domain') || typeof value !== 'string' || !value.trim()) {
    return res.status(400).json({ error: 'type must be "address" or "domain" and value must be a non-empty string' });
  }
  const normalized = value.trim().toLowerCase();
  if (type === 'domain') {
    // Accept bare domains and leading-dot wildcard forms (e.g. "example.com", ".example.com")
    const bare = normalized.startsWith('.') ? normalized.slice(1) : normalized;
    const domainRe = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*\.[a-z]{2,}$/i;
    if (!domainRe.test(bare)) {
      return res.status(400).json({ error: 'Invalid domain format' });
    }
  } else {
    const emailRe = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRe.test(normalized)) {
      return res.status(400).json({ error: 'Invalid email address format' });
    }
  }
  const key = type === 'address' ? 'addresses' : 'domains';
  await query(`
    UPDATE users
    SET preferences = jsonb_set(
      -- Inner jsonb_set guarantees the imageWhitelist key exists before the outer
      -- one tries to write a child key. jsonb_set silently returns the target
      -- unchanged when an intermediate path element is missing, so without this
      -- the add would be a no-op for users whose preferences predate the feature.
      jsonb_set(
        COALESCE(preferences, '{}'::jsonb),
        '{imageWhitelist}',
        COALESCE(preferences->'imageWhitelist', '{}'::jsonb)
      ),
      ARRAY['imageWhitelist', $2::text],
      (
        SELECT COALESCE(jsonb_agg(DISTINCT val), '[]'::jsonb)
        FROM jsonb_array_elements_text(
          COALESCE(preferences->'imageWhitelist'->$2::text, '[]'::jsonb)
          || jsonb_build_array($3::text)
        ) AS val
      )
    )
    WHERE id = $1
  `, [req.session.userId, key, normalized]);
  res.json({ ok: true });
});

// ── Recovery email ────────────────────────────────────────────────────────────

// Changing the recovery email takes the confirmation an API token takes (apiTokenReauth.js):
// the address receives password resets and, when two-factor is required, sign-in codes, so a
// session left open, or taken, must not be able to redirect them. A user whose second factor is
// that emailed code ('totpSetup' there) confirms with their password.
async function recoveryEmailReauth(user) {
  const reauth = await reauthFor(user);
  return reauth === 'totpSetup' ? 'password' : reauth;
}

router.get('/profile/recovery-email', async (req, res) => {
  if (!req.session.userId) return res.status(401).json({ error: 'Not authenticated' });
  const user = await userForReauth(req.session.userId);
  if (!user) return res.status(401).json({ error: 'Not authenticated' });
  const result = await query('SELECT recovery_email FROM users WHERE id = $1', [user.id]);
  res.json({ email: result.rows[0]?.recovery_email || null, ...(await reauthState(req, user, await recoveryEmailReauth(user))) });
});

const escapeHtml = value => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// Tells the address being replaced, so a change the owner did not make does not go unnoticed.
async function noticeRecoveryEmailChange(oldAddress, newAddress, username) {
  const to = newAddress ? `It now goes to ${maskEmail(newAddress)}.` : 'The account no longer has one.';
  try {
    await sendSystemEmail({
      to: oldAddress,
      subject: 'Your MailFlow recovery email was changed',
      text: `The recovery email for the MailFlow account ${username} was changed from this address. ${to}\n\nIf you did not make this change, contact your MailFlow administrator.`,
      html: `<div style="font-family:-apple-system,Arial,sans-serif;max-width:480px;margin:0 auto;padding:32px;color:#1a1a1a;">
        <h2 style="margin:0 0 12px;font-size:18px;font-weight:600;">Your recovery email was changed</h2>
        <p style="color:#555;line-height:1.6;margin:0 0 12px;">The recovery email for the MailFlow account <strong>${escapeHtml(username)}</strong> was changed from this address. ${escapeHtml(to)}</p>
        <p style="color:#555;line-height:1.6;margin:0;">If you did not make this change, contact your MailFlow administrator.</p>
      </div>`,
    });
  } catch (err) {
    console.error('Recovery email change notice failed:', err.message);
  }
}

router.patch('/profile/recovery-email', async (req, res) => {
  if (!req.session.userId) return res.status(401).json({ error: 'Not authenticated' });
  const { email } = req.body;
  if (email === undefined) return res.status(400).json({ error: 'email required' });
  const trimmed = email ? String(email).trim().toLowerCase() : null;
  if (trimmed && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
    return res.status(400).json({ error: 'Invalid email address' });
  }
  const userId = req.session.userId;
  const current = await query('SELECT recovery_email FROM users WHERE id = $1', [userId]);
  const previous = current.rows[0]?.recovery_email ?? null;
  const changed = (trimmed || null) !== previous;
  if (!changed) return res.json({ ok: true });

  const user = await userForReauth(userId);
  if (!user) return res.status(401).json({ error: 'Not authenticated' });
  const { refusal } = await confirmReauth(req, user, await recoveryEmailReauth(user));
  if (refusal) return res.status(refusal.status).set(refusal.headers ?? {}).json(refusal.body);

  await withTransaction(async client => {
    await client.query('UPDATE users SET recovery_email = $1 WHERE id = $2', [trimmed || null, userId]);
    // A reset link or login code already sent to the old address must stop working, as when
    // an admin changes it (routes/admin.js): the old address may be why it is changing.
    await client.query('DELETE FROM password_reset_tokens WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM email_otp_tokens WHERE user_id = $1', [userId]);
  });
  if (previous) noticeRecoveryEmailChange(previous, trimmed || null, user.username);
  res.json({ ok: true });
});

// ── Password reset ────────────────────────────────────────────────────────────

// POST /api/auth/forgot-password — public, rate-limited
// Looks up a user by recovery_email and sends a reset link.
// Always returns 200 to avoid leaking whether a recovery email exists.
router.post('/forgot-password', authLimiter, async (req, res) => {
  const authSetting = await query(
    "SELECT value FROM system_settings WHERE key = 'internal_auth_disabled'"
  );
  if (authSetting.rows[0]?.value === 'true') {
    return res.status(403).json({ error: 'Password login is disabled on this server.' });
  }

  const { email } = req.body;
  if (!email || typeof email !== 'string') return res.status(400).json({ error: 'Email required' });
  const trimmed = email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
    return res.status(400).json({ error: 'Invalid email address' });
  }

  try {
    const result = await query(
      'SELECT id, password_hash FROM users WHERE recovery_email = $1',
      [trimmed]
    );
    const user = result.rows[0];

    // Only send a reset email if the account exists and has a password.
    // SSO-only accounts (no password_hash) silently skip — we still return 200.
    if (user && user.password_hash) {
      const rawToken = crypto.randomBytes(32).toString('hex');
      const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
      const expiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1-hour window
      const resetUrl = `${process.env.APP_URL || ''}/?reset_token=${rawToken}`;

      // Send the email before persisting the token. If delivery fails, nothing is
      // saved and the user can retry cleanly.
      // Transport preference: system SMTP → account owner's first personal SMTP account.
      const emailSubject = 'Reset your MailFlow password';
      const emailText = `You requested a password reset for your MailFlow account.\n\nClick the link below to set a new password. This link expires in 1 hour.\n\n${resetUrl}\n\nIf you did not request this, you can ignore this email.`;
      const emailHtml = `
        <div style="font-family:-apple-system,Arial,sans-serif;max-width:480px;margin:0 auto;padding:32px;color:#1a1a1a;">
          <div style="margin-bottom:24px;">
            <span style="font-size:22px;font-weight:700;color:#1a1a1a;">Mail</span><span style="font-size:22px;font-weight:600;color:#7c6af7;">Flow</span>
          </div>
          <h2 style="margin:0 0 12px;font-size:18px;font-weight:600;">Reset your password</h2>
          <p style="color:#555;line-height:1.6;margin:0 0 24px;">Click the button below to set a new password. This link expires in 1 hour.</p>
          <a href="${resetUrl}" style="display:inline-block;padding:12px 24px;background:#7c6af7;color:white;border-radius:8px;text-decoration:none;font-weight:500;font-size:14px;margin-bottom:24px;">Reset password</a>
          <p style="color:#999;font-size:12px;margin:0;">If you did not request a password reset, you can ignore this email. Your password will not change.</p>
        </div>
      `;

      let transport = null;
      let fromHeader = null;

      // 1. Try system SMTP
      try {
        const sysResult = await query("SELECT value FROM system_settings WHERE key = 'system_email_config'");
        if (sysResult.rows.length) {
          const cfg = JSON.parse(sysResult.rows[0].value);
          const pass = cfg.pass ? decrypt(cfg.pass) : null;
          if (cfg.host && cfg.user && pass) {
            const policy = await getConnectionPolicy();
            const sysResolved = await resolveForConnection(cfg.host, { allowPrivate: policy.allowPrivateHosts });
            const sysTls = { rejectUnauthorized: true };
            if (sysResolved.servername) sysTls.servername = sysResolved.servername;
            transport = createSmtpTransport(sysResolved, {
              port: cfg.port || 587,
              secure: (cfg.port || 587) === 465,
              auth: { user: cfg.user, pass }, tls: sysTls,
            });
            fromHeader = `${cfg.fromName || 'MailFlow'} <${cfg.fromEmail || cfg.user}>`;
          }
        }
      } catch { /* fall through to personal account */ }

      // 2. Fall back to the account owner's first personal SMTP account,
      //    then any admin's first SMTP account (mirrors the invite email fallback).
      if (!transport) {
        const accountResult = await query(
          `SELECT ea.* FROM email_accounts ea
           JOIN users u ON ea.user_id = u.id
           WHERE ea.enabled = true AND ea.smtp_host IS NOT NULL
             AND (ea.user_id = $1 OR u.is_admin = true)
           ORDER BY (ea.user_id = $1) DESC, ea.created_at
           LIMIT 1`,
          [user.id]
        );
        if (accountResult.rows.length) {
          const acct = accountResult.rows[0];
          let smtpAuth;
          if ((acct.oauth_provider === 'microsoft' || acct.oauth_provider === 'google') && acct.oauth_access_token) {
            smtpAuth = { type: 'OAuth2', user: acct.auth_user || acct.email_address, accessToken: decrypt(acct.oauth_access_token) };
          } else {
            smtpAuth = { user: acct.auth_user, pass: decrypt(acct.auth_pass) };
          }
          const policy = await getConnectionPolicy();
          const acctResolved = await resolveForConnection(acct.smtp_host, { allowPrivate: policy.allowPrivateHosts });
          const acctTls = { rejectUnauthorized: policy.allowInsecureTls ? !acct.imap_skip_tls_verify : true };
          if (acctResolved.servername) acctTls.servername = acctResolved.servername;
          transport = createSmtpTransport(acctResolved, {
            port: acct.smtp_port,
            secure: acct.smtp_port === 465,
            requireTLS: acct.smtp_port !== 465 && !policy.allowInsecureTls,
            auth: smtpAuth, tls: acctTls,
          });
          fromHeader = `${acct.name} <${acct.email_address}>`;
        }
      }

      if (!transport) throw new Error('No email transport available');
      await transport.sendMail({ from: fromHeader, to: trimmed, subject: emailSubject, text: emailText, html: emailHtml });

      await query('DELETE FROM password_reset_tokens WHERE user_id = $1', [user.id]);
      await query(
        'INSERT INTO password_reset_tokens (user_id, token_hash, expires_at) VALUES ($1, $2, $3)',
        [user.id, tokenHash, expiresAt]
      );
    }
  } catch (err) {
    console.error('forgot-password error:', err.message);
    // Don't expose internal errors — fall through to the generic success response
  }

  res.json({ ok: true });
});

// POST /api/auth/reset-password — public, rate-limited
router.post('/reset-password', authLimiter, async (req, res) => {
  const { token, password } = req.body;
  if (!token || typeof token !== 'string') return res.status(400).json({ error: 'Token required' });
  if (!password || typeof password !== 'string' || password.length < 8) {
    return res.status(400).json({ error: 'Password must be at least 8 characters' });
  }

  const tokenHash = crypto.createHash('sha256').update(token.trim()).digest('hex');
  try {
    // The link is spent, the password set, and trusted devices, API tokens and linked identities
    // revoked together or not at all: a failure part-way must not leave a new password, a spent
    // link and tokens that survived, with nothing left to retry with.
    const reset = await withTransaction(async (client) => {
      // Atomically consume the token — DELETE RETURNING prevents two concurrent resets
      // from both reading a valid token, both updating the password, and only then deleting.
      const tokenResult = await client.query(
        `DELETE FROM password_reset_tokens
         WHERE token_hash = $1 AND expires_at > NOW()
         RETURNING user_id`,
        [tokenHash]
      );
      if (!tokenResult.rows.length) return null;
      const id = tokenResult.rows[0].user_id;

      const hash = await bcrypt.hash(password, 12);
      const { rows: [user] } = await client.query('SELECT username FROM users WHERE id = $1 FOR UPDATE', [id]);
      await client.query('UPDATE users SET password_hash = $1 WHERE id = $2', [hash, id]);
      // Revoke trusted devices, API tokens and, while password sign-in is on, linked single sign-on
      // identities here, and every session below, so a pre-existing (possibly attacker) session,
      // device, token or linked account can't survive a compromise-driven password reset (#714).
      await client.query('DELETE FROM trusted_devices WHERE user_id = $1', [id]);
      // Identities before tokens: removing them reads the sign-in policy row shared, and an admin's
      // policy change updates that row before it deletes tokens, so the two cannot wait on each other.
      const removed = await removeIdentitiesForPasswordReset(client, id);
      await client.query('DELETE FROM api_tokens WHERE user_id = $1', [id]);
      return { id, username: user?.username, removed };
    });
    if (!reset) {
      return res.status(400).json({ error: 'Invalid or expired reset link' });
    }
    const { id: userId, username, removed } = reset;
    // Sessions end once the transaction has committed, so a rolled-back reset leaves them alone.
    await destroyUserSessions(userId);
    if (removed.length) console.log(`[auth] password reset for ${username} removed ${removed.length} linked identity(s): ${removed.map(i => i.provider_name).join(', ')}`);
    removed.forEach(() => logAuthEvent('identity_unlinked', { userId, username, ip: req.ip, success: true }));

    res.locals.resetRateLimit?.();
    res.json({ ok: true });
  } catch (err) {
    console.error('reset-password error:', err.message);
    res.status(500).json({ error: 'Failed to reset password' });
  }
});

// ── Web Push ──────────────────────────────────────────────────────────────────

// Returns the VAPID public key so the frontend can subscribe via PushManager.
router.get('/push/vapid-key', (req, res) => {
  if (!req.session.userId) return res.status(401).json({ error: 'Not authenticated' });
  if (!pushConfigured) {
    return res.status(503).json({ error: 'Push notifications are not configured on this server.' });
  }
  res.json({ publicKey: process.env.VAPID_PUBLIC_KEY });
});

// Store a push subscription for the current user/device.
// The browser generates a unique endpoint + encryption keys on subscribe().
// We upsert so that re-subscribing (e.g. after clearing browser data) just
// refreshes the keys rather than creating a duplicate row.
router.post('/push/subscribe', async (req, res) => {
  if (!req.session.userId) return res.status(401).json({ error: 'Not authenticated' });
  const { endpoint, keys } = req.body || {};
  if (!endpoint || typeof endpoint !== 'string' ||
      !keys?.p256dh || typeof keys.p256dh !== 'string' ||
      !keys?.auth   || typeof keys.auth   !== 'string') {
    return res.status(400).json({ error: 'Invalid push subscription object.' });
  }
  // Validate the push endpoint — a logged-in user could otherwise register an
  // internal URL and use new-mail events to make the server POST to it (SSRF).
  let endpointUrl;
  try { endpointUrl = new URL(endpoint); } catch {
    return res.status(400).json({ error: 'Push endpoint is not a valid URL.' });
  }
  if (endpointUrl.protocol !== 'https:') {
    return res.status(400).json({ error: 'Push endpoint must use HTTPS.' });
  }
  const hostErr = await validateHost(endpointUrl.hostname);
  if (hostErr) return res.status(400).json({ error: 'Push endpoint host is not allowed.' });
  try {
    await query(
      `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, endpoint) DO UPDATE SET p256dh = $3, auth = $4`,
      [req.session.userId, endpoint, keys.p256dh, keys.auth]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error('push/subscribe error:', err.message);
    res.status(500).json({ error: 'Failed to save push subscription.' });
  }
});

// Remove a push subscription when the user disables notifications.
router.post('/push/unsubscribe', async (req, res) => {
  if (!req.session.userId) return res.status(401).json({ error: 'Not authenticated' });
  const { endpoint } = req.body || {};
  if (!endpoint || typeof endpoint !== 'string') {
    return res.status(400).json({ error: 'endpoint required.' });
  }
  try {
    await query(
      'DELETE FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2',
      [req.session.userId, endpoint]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error('push/unsubscribe error:', err.message);
    res.status(500).json({ error: 'Failed to remove push subscription.' });
  }
});

export default router;
