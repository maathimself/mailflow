import { randomBytes, createHash } from 'crypto';
import { request as httpsRequest } from 'https';
import { request as httpRequest } from 'http';
import { Router } from 'express';
import { createRemoteJWKSet, jwtVerify, customFetch } from 'jose';
import { query, pool, withTransaction } from '../services/db.js';
import { requireAuth } from '../middleware/auth.js';
import { decrypt, isEncrypted } from '../services/encryption.js';
import { imapManager } from '../index.js';
import { validateHost } from '../services/hostValidation.js';
import { getConnectionPolicy } from '../services/connectionPolicy.js';
import { logAuthEvent } from '../services/authEvents.js';
import { aiEnabledForNewUser } from '../services/aiNewUsers.js';
import { unlinkUserIdentity } from '../services/userIdentities.js';
import { isUuid } from '../utils/uuid.js';
import { recordOidcConfirmation } from '../services/oidcConfirmation.js';
import { revokedTokensNote } from '../services/apiTokens.js';
import { confirmReauth, reauthFor, reauthState, userForReauth } from '../services/apiTokenReauth.js';
import { beginSecondFactor } from '../services/secondFactor.js';

// In-memory OIDC discovery cache keyed by issuerUrl
const discoveryCache = new Map();
const DISCOVERY_TTL_MS = 5 * 60 * 1000;
// How far before a reauth flow began its id_token's auth_time may lie: clock skew, nothing more.
const REAUTH_CLOCK_SKEW_MS = 60 * 1000;
// Said when the provider vouched without asking for credentials again: what to do about it. An
// identity provider that keeps its own session (Authentik, #835) can answer from it every time.
const REAUTH_STALE_ERROR = 'Your provider did not ask you to sign in again. Sign out at your provider, then confirm again.';

// Linking an identity takes the confirmation creating an API token does (#714): the password, the
// two-factor code or a fresh sign-in through a provider already linked, checked by
// POST /api/auth/oidc/link-confirm with the rule in services/apiTokenReauth.js. A session on its
// own cannot add one, since an identity signs in as the account past a password reset and without
// its two-factor code. The confirmation counts for five minutes, for one link: the link start
// spends it.
const LINK_CONFIRMATION_MS = 5 * 60 * 1000;

function recordLinkConfirmation(session, userId, now = Date.now()) {
  session.linkConfirmation = { at: now, userId };
  return new Date(now + LINK_CONFIRMATION_MS);
}

// Whether the session's user confirmed in the last five minutes.
function linkConfirmed(session, now = Date.now()) {
  const record = session?.linkConfirmation;
  if (!record || typeof record.userId !== 'string' || record.userId !== session.userId) return false;
  return Number.isFinite(record.at) && record.at <= now && now - record.at <= LINK_CONFIRMATION_MS;
}

// Fetch that skips TLS certificate verification — only used when allow_insecure is set.
function makeInsecureFetch(signal) {
  return function insecureFetch(url, { method = 'GET', headers = {}, body, signal: optsSignal } = {}) {
    return new Promise((resolve, reject) => {
      const effectiveSignal = optsSignal ?? signal;
      const parsed = new URL(url);
      const isHttps = parsed.protocol === 'https:';
      const port = parsed.port ? parseInt(parsed.port) : (isHttps ? 443 : 80);
      const reqFn = isHttps ? httpsRequest : httpRequest;
      const chunks = [];
      const req = reqFn(
        { hostname: parsed.hostname, port, path: parsed.pathname + parsed.search, method, headers, rejectUnauthorized: false },
        res => {
          res.on('data', c => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, json: async () => JSON.parse(text), text: async () => text });
          });
          res.on('error', reject);
        }
      );
      req.on('error', reject);
      if (effectiveSignal) effectiveSignal.addEventListener('abort', () => req.destroy(), { once: true });
      if (body) req.write(body);
      req.end();
    });
  };
}

async function getDiscovery(issuerUrl, allowInsecure = false) {
  const parsed = new URL(issuerUrl);
  if (!allowInsecure && parsed.protocol !== 'https:') throw new Error('OIDC issuer URL must use HTTPS');

  // Re-validate at runtime: the saved issuer may predate host validation,
  // or DNS may have changed since the record was saved. Honors the admin's
  // "Allow private / local hosts" policy the same way saving the provider does (#494),
  // and because this runs BEFORE the cache lookup, toggling the policy off blocks a
  // private issuer immediately rather than after the discovery TTL.
  const policy = await getConnectionPolicy();
  const allowPrivate = policy.allowPrivateHosts;
  if (!allowInsecure) {
    const issuerHostErr = await validateHost(parsed.hostname, { allowPrivate });
    if (issuerHostErr) throw new Error(`OIDC issuer host rejected: ${issuerHostErr}`);
  }

  const cacheKey = `${issuerUrl}:${allowInsecure}`;
  const cached = discoveryCache.get(cacheKey);
  if (cached && Date.now() - cached.cachedAt < DISCOVERY_TTL_MS) {
    return { doc: cached.doc, jwks: cached.jwks };
  }
  const wellKnown = issuerUrl.replace(/\/$/, '') + '/.well-known/openid-configuration';
  const signal = AbortSignal.timeout(10000);
  const fetchFn = allowInsecure ? makeInsecureFetch(signal) : fetch;
  const fetchOpts = allowInsecure ? {} : { signal };
  const res = await fetchFn(wellKnown, fetchOpts);
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) {
      throw new Error(`OIDC discovery blocked (${res.status}): the server cannot reach ${wellKnown} — ensure the well-known endpoint is publicly accessible from the MailFlow server`);
    }
    throw new Error(`OIDC discovery failed for ${issuerUrl}: ${res.status}`);
  }
  const doc = await res.json();
  const normConfigured = issuerUrl.replace(/\/$/, '');
  const normDiscovered = (doc.issuer || '').replace(/\/$/, '');
  if (normDiscovered !== normConfigured) {
    throw new Error(`OIDC issuer mismatch: configured "${normConfigured}", got "${normDiscovered}"`);
  }
  for (const field of ['authorization_endpoint', 'token_endpoint', 'jwks_uri']) {
    const url = doc[field];
    if (!url) throw new Error(`OIDC discovery missing required field: ${field}`);
    let endpointParsed;
    try { endpointParsed = new URL(url); } catch {
      throw new Error(`OIDC discovery returned invalid URL for ${field}: ${url}`);
    }
    if (!allowInsecure) {
      if (endpointParsed.protocol !== 'https:') {
        throw new Error(`OIDC discovery returned non-HTTPS ${field}: ${url}`);
      }
      const hostErr = await validateHost(endpointParsed.hostname, { allowPrivate });
      if (hostErr) throw new Error(`OIDC discovery ${field} points to a disallowed host: ${hostErr}`);
    }
  }
  const jwksOptions = allowInsecure ? { [customFetch]: makeInsecureFetch() } : {};
  const jwks = createRemoteJWKSet(new URL(doc.jwks_uri), jwksOptions);
  discoveryCache.set(cacheKey, { doc, jwks, cachedAt: Date.now() });
  return { doc, jwks };
}

function generatePKCE() {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

function getRedirectUri(provider) {
  return `${process.env.APP_URL}/auth/oidc/${provider.slug}/callback`;
}

// Returns true/false when admin_group_claim is configured, null when not configured.
// true  → user should be admin
// false → user should not be admin
// null  → feature not configured; leave is_admin unchanged
function resolveAdminFromClaim(payload, provider) {
  if (!provider.admin_group_claim || !provider.admin_group_value) return null;
  const val = payload[provider.admin_group_claim];
  if (val === undefined) return false;
  if (Array.isArray(val)) return val.includes(provider.admin_group_value);
  if (typeof val === 'string') return val === provider.admin_group_value;
  return false;
}

// Resolve the value used to match an SSO login to an existing MailFlow account during the
// initial link (login_existing_only). The claim name is admin-configured (default 'email',
// the historical behavior) and read from the *verified* id_token; the result is always matched
// against users.username. An admin who selects a non-email claim (e.g. 'preferred_username' or
// Entra's 'upn') is trusting their IdP to make that claim unique and not user-editable — which
// is why 'email' stays the default and anything else is explicit opt-in. Returns a lowercased,
// trimmed string, or null when the claim is absent/blank/non-string (which the caller treats as
// "no matching account"). See issue #289. Never matches secondary email_accounts addresses —
// proving control of a mailbox a user added must not log you in as that user.
const DANGEROUS_CLAIM_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
export function resolveLoginMatchValue(provider, payload, email) {
  const claim = (provider?.login_match_claim || 'email').trim() || 'email';
  // Never index the payload by an object-prototype key. `payload["__proto__"]` from JSON.parse is
  // a string own-property that would pass the typeof guard below; the others resolve to functions.
  // Belt-and-suspenders with admin.js validation, and it also protects any pre-existing bad row.
  if (claim !== 'email' && DANGEROUS_CLAIM_KEYS.has(claim)) return null;
  const raw = claim === 'email' ? email : payload?.[claim];
  return typeof raw === 'string' && raw.trim() ? raw.trim().toLowerCase() : null;
}

// A first SSO sign-in names an account whose username nobody has confirmed as its owner's: it was
// typed at registration, where anyone with an invite (or open registration) may type a colleague's
// address. Joining it would hand that colleague's sign-in, and any admin rights from the group
// claim, to whoever registered it, whose password and session keep working
// (GHSA-wp63-87pv-m7v5, GHSA-g4q2-76h7-mph6). The owner links SSO from Settings while signed in,
// or an admin confirms the username; until then the sign-in is refused and logged for the admin.
function refuseUnconfirmedMatch(req, res, user) {
  logAuthEvent('sso_match_refused', { userId: user.id, username: user.username, ip: req.ip, success: false });
  return oidcError(res, 'login', 'This account cannot be joined to single sign-on automatically. Ask your administrator to confirm it, or sign in with your password and link single sign-on in Settings.');
}

// Seed users.display_name from the OIDC 'name' (profile) claim on first association, but only
// when it is currently empty — never overwrite a value the user or admin set. Bounded to the
// column width (VARCHAR(100)). Best-effort nicety; requested in #289.
async function maybeBackfillDisplayName(client, userId, payload) {
  const name = typeof payload?.name === 'string' ? payload.name.trim() : '';
  if (!name) return;
  await client.query(
    "UPDATE users SET display_name = $1 WHERE id = $2 AND (display_name IS NULL OR display_name = '')",
    [name.slice(0, 100), userId]
  );
}

// Record how the user signed in so logout can offer RP-initiated (end-session) logout.
// The raw id_token is kept for use as id_token_hint; the provider id lets logout look up
// its issuer and the rp_initiated_logout toggle. Both are cleared when the session is
// destroyed at logout. A sign-in does not confirm the user for creating an API token: only the
// reauth action below does, which makes the provider ask for credentials again.
function rememberOidcSession(req, providerId, idToken) {
  req.session.oidcProviderId = providerId;
  if (idToken) req.session.oidcIdToken = idToken;
}

// Sign `user` in after the provider vouched for them, with the same second step as password
// login (GHSA-48gw-3xw6-9v67): the user's own authenticator, and the admin's "2FA required"
// policy, unless the provider is marked as already enforcing MFA. A remembered device skips
// it, as it does for password login. When a second step is needed the browser goes to the
// login page, which asks for it; the provider rides along to the session it creates.
async function finishSsoLogin(req, res, client, user, provider, idToken) {
  const { rows: [factors] } = await client.query(
    'SELECT totp_enabled, recovery_email FROM users WHERE id = $1',
    [user.id]
  );
  await new Promise((resolve, reject) => req.session.regenerate(err => err ? reject(err) : resolve()));
  const second = await beginSecondFactor(req, { ...user, ...factors }, {
    sso: { providerId: provider.id, idToken },
    idpEnforcesMfa: provider.idp_enforces_mfa === true,
  });
  if (second.step !== 'none') {
    await new Promise((resolve, reject) => req.session.save(err => err ? reject(err) : resolve()));
    return res.redirect('/login?oidc_mfa=1');
  }
  req.session.userId = user.id;
  req.session.username = user.username;
  req.session.isAdmin = user.is_admin;
  rememberOidcSession(req, provider.id, idToken);
  await new Promise((resolve, reject) => req.session.save(err => err ? reject(err) : resolve()));
  imapManager.connectAllForUser(user.id);
  logAuthEvent('sso_login', { username: user.username, userId: user.id, ip: req.ip, success: true });
  return res.redirect('/?oidc_success=login');
}

// Build the OIDC RP-initiated logout (end-session) URL for a session that signed in via
// a provider with rp_initiated_logout enabled. Returns null when it does not apply — no
// provider on the session, the toggle is off, the provider is gone, discovery fails, or
// the issuer advertises no end_session_endpoint — so logout falls back to local-only.
// Never throws: logging out must always succeed locally regardless of the IdP.
export async function buildEndSessionUrl({ providerId, idToken } = {}) {
  if (!providerId) return null;
  try {
    const { rows } = await query(
      'SELECT issuer_url, client_id, allow_insecure, rp_initiated_logout FROM oidc_providers WHERE id = $1',
      [providerId]
    );
    const provider = rows[0];
    if (!provider || !provider.rp_initiated_logout) return null;

    const { doc } = await getDiscovery(provider.issuer_url, provider.allow_insecure);
    if (!doc.end_session_endpoint) return null;

    const params = new URLSearchParams({ client_id: provider.client_id });
    if (idToken) params.set('id_token_hint', idToken);
    // post_logout_redirect_uri must be registered with the IdP; omit it when APP_URL is
    // unset (dev) so the request stays valid and the IdP shows its own logged-out page.
    if (process.env.APP_URL) params.set('post_logout_redirect_uri', `${process.env.APP_URL}/login`);

    return `${doc.end_session_endpoint}?${params}`;
  } catch (err) {
    console.error('buildEndSessionUrl failed:', err.message);
    return null;
  }
}

// ── Public API router (mounted at /api/auth/oidc) ─────────────────────────────

const oidcApiRouter = Router();

// List enabled providers — shown on login page, no auth required
oidcApiRouter.get('/providers', async (req, res) => {
  try {
    const result = await query(
      'SELECT id, name, slug FROM oidc_providers WHERE enabled = true ORDER BY name ASC'
    );
    res.json({ providers: result.rows });
  } catch {
    res.status(500).json({ error: 'Failed to load providers' });
  }
});

// List identities linked to the current user, and what linking another has to be confirmed with
// (#714), as the API token form is told: with 'oidc', the providers a sign-in can confirm with and
// until when the last one counts.
oidcApiRouter.get('/identities', requireAuth, async (req, res) => {
  try {
    const user = await userForReauth(req.session.userId);
    if (!user) return res.status(401).json({ error: 'Not authenticated' });
    const result = await query(
      `SELECT ui.id, ui.issuer, ui.email, ui.created_at, ui.last_used_at,
              op.name AS provider_name, op.slug AS provider_slug
       FROM user_identities ui
       JOIN oidc_providers op ON op.id = ui.provider_id
       WHERE ui.user_id = $1
       ORDER BY ui.created_at ASC`,
      [req.session.userId]
    );
    res.json({
      identities: result.rows,
      ...(await reauthState(req, user, await reauthFor(user))),
    });
  } catch {
    res.status(500).json({ error: 'Failed to load identities' });
  }
});

// Confirms the user before a link (#714), as creating an API token is confirmed and with its
// refusals, limits and log entries (never 401: the web client signs out on one). A fresh sign-in
// through single sign-on is spent here, as a token spends it. The link start takes what this
// records, once, within five minutes.
oidcApiRouter.post('/link-confirm', requireAuth, async (req, res) => {
  try {
    const user = await userForReauth(req.session.userId);
    if (!user) return res.status(401).json({ error: 'Not authenticated' });
    const { refusal } = await confirmReauth(req, user, await reauthFor(user));
    if (refusal) return res.status(refusal.status).set(refusal.headers ?? {}).json(refusal.body);
    const until = recordLinkConfirmation(req.session, user.id);
    res.json({ ok: true, until: until.toISOString() });
  } catch (err) {
    console.error('OIDC link confirmation error:', err.message);
    res.status(500).json({ error: 'Failed to confirm' });
  }
});

// Unlink an identity from the current user, unless it is their last way to sign in: with no
// identity left they need a password, and password sign-in turned on (#714). The API tokens
// confirmed through its provider go with the user's last identity there (#617).
oidcApiRouter.delete('/identities/:id', requireAuth, async (req, res) => {
  if (!isUuid(req.params.id)) return res.status(404).json({ error: 'Identity not found' });
  try {
    const result = await withTransaction(client => unlinkUserIdentity(client, req.session.userId, req.params.id));
    if (result.notFound) return res.status(404).json({ error: 'Identity not found' });
    if (result.lastSignIn) {
      return res.status(400).json({ error: 'Cannot unlink your only login method. Set a password first.' });
    }
    logAuthEvent('identity_unlinked', { userId: req.session.userId, username: req.session.username, ip: req.ip, success: true });
    if (result.revokedTokens) {
      console.log(`[oidc] user ${req.session.userId} unlinked their last identity at ${result.identity.provider_slug}${revokedTokensNote(result.revokedTokens)}`);
    }
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: 'Failed to unlink identity' });
  }
});

export default oidcApiRouter;

// ── Browser router (mounted at /auth/oidc — no /api prefix) ──────────────────
// These routes produce browser redirects, not JSON responses.

export const oidcBrowserRouter = Router();

// Error redirect: login-flow errors go to /login?oidc_error= (shown on LoginPage);
// link- and reauth-flow errors go to /?oidc_error= (shown as a toast inside MailApp).
function oidcError(res, action, message) {
  const base = action === 'link' || action === 'reauth' ? '/' : '/login';
  return res.redirect(`${base}?oidc_error=${encodeURIComponent(message)}`);
}

// Step 1: redirect the browser to the OIDC provider's authorization endpoint.
// action=link adds an identity to the signed-in account, once its user has confirmed (#714);
// action=reauth has the provider vouch again for the signed-in user, which creating an API token
// needs when the account cannot sign in with a password (#617).
oidcBrowserRouter.get('/:slug/start', async (req, res) => {
  const { slug } = req.params;
  const action = ['link', 'reauth'].includes(req.query.action) ? req.query.action : 'login';
  const isLink = action === 'link';

  if (action !== 'login' && !req.session?.userId) {
    return oidcError(res, action, 'Not authenticated');
  }
  // The screen-lock gate in index.js (#235) covers only /api, not this router. A locked session
  // must not link another identity to the account, or sign in again to get an unlocked session.
  if (req.session?.locked) {
    return oidcError(res, action, 'Screen was locked — please try again');
  }
  // A link takes a confirmation just given (POST /api/auth/oidc/link-confirm), and spends it: the
  // next link needs one of its own. Refused before the provider is looked up.
  if (isLink) {
    if (!linkConfirmed(req.session)) {
      return oidcError(res, action, 'Confirm it is you first — link from Settings → Security');
    }
    delete req.session.linkConfirmation;
  }

  try {
    const provResult = await query(
      'SELECT * FROM oidc_providers WHERE slug = $1 AND enabled = true',
      [slug]
    );
    if (!provResult.rows.length) {
      return oidcError(res, action, 'SSO provider not found');
    }
    const provider = provResult.rows[0];
    const { doc } = await getDiscovery(provider.issuer_url, provider.allow_insecure);

    const state = randomBytes(16).toString('hex');
    const nonce = randomBytes(16).toString('hex');
    const { verifier, challenge } = generatePKCE();

    req.session.oidcPending = {
      state,
      nonce,
      verifier,
      providerId: provider.id,
      action,
      linkUserId: isLink ? req.session.userId : undefined,
      reauthUserId: action === 'reauth' ? req.session.userId : undefined,
      // The callback checks the id_token's auth_time against this.
      startedAt: action === 'reauth' ? Date.now() : undefined,
      expiresAt: Date.now() + 10 * 60 * 1000,
    };

    const params = new URLSearchParams({
      client_id: provider.client_id,
      response_type: 'code',
      redirect_uri: getRedirectUri(provider),
      scope: provider.scopes || 'openid email profile',
      state,
      nonce,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    });
    // A reauth has to be a sign-in just made, not a session the provider still holds: prompt=login
    // asks for credentials again, and max_age makes auth_time required in the id_token, which the
    // callback checks, since not every provider honours either. max_age is the callback's own
    // tolerance, not 0: a sign-in that recent is one the callback accepts anyway, so nothing is
    // loosened, and Authentik ignores 0 and honours prompt=login only once per session (#835),
    // while it does ask again for a sign-in older than a positive max_age.
    if (action === 'reauth') {
      params.set('prompt', 'login');
      params.set('max_age', String(REAUTH_CLOCK_SKEW_MS / 1000));
    }

    // Save session before redirecting so the PKCE verifier and state nonce are
    // committed to the store before the provider redirects back with the code.
    await new Promise((resolve, reject) => req.session.save(err => err ? reject(err) : resolve()));
    res.redirect(`${doc.authorization_endpoint}?${params}`);
  } catch (err) {
    console.error('OIDC start error:', err.message);
    return oidcError(res, action, 'Failed to initiate SSO');
  }
});

// Step 2: handle the authorization code callback from the OIDC provider
oidcBrowserRouter.get('/:slug/callback', async (req, res) => {
  const { code, state, error, error_description } = req.query;

  const pending = req.session.oidcPending;
  const pendingAction = pending?.action || 'login';

  // Also covers a flow that started before the lock, e.g. auto-lock in another tab.
  if (req.session.locked) {
    delete req.session.oidcPending;
    return oidcError(res, pendingAction, 'Screen was locked — please try again');
  }

  if (error) {
    console.error('OIDC provider error:', error, error_description);
    return oidcError(res, pendingAction, error_description || error);
  }

  if (!pending || Date.now() > pending.expiresAt) {
    delete req.session.oidcPending;
    return oidcError(res, pendingAction, 'SSO session expired — please try again');
  }
  if (!state || state !== pending.state) {
    delete req.session.oidcPending;
    return oidcError(res, pendingAction, 'Invalid SSO state — please try again');
  }
  if (!code) {
    delete req.session.oidcPending;
    return oidcError(res, pendingAction, 'No authorization code received');
  }

  // Clear the pending state before any async work so it cannot be replayed
  delete req.session.oidcPending;

  const client = await pool.connect();
  try {
    const provResult = await client.query(
      'SELECT * FROM oidc_providers WHERE id = $1 AND enabled = true',
      [pending.providerId]
    );
    if (!provResult.rows.length) {
      return oidcError(res, pending.action, 'SSO provider not found or disabled');
    }
    const provider = provResult.rows[0];
    const { doc, jwks } = await getDiscovery(provider.issuer_url, provider.allow_insecure);
    const redirectUri = getRedirectUri(provider);
    const clientSecret = isEncrypted(provider.client_secret)
      ? decrypt(provider.client_secret)
      : provider.client_secret;

    // Exchange authorization code for tokens
    const tokenParams = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: provider.client_id,
      client_secret: clientSecret,
      code_verifier: pending.verifier,
    });
    const tokenFetch = provider.allow_insecure ? makeInsecureFetch() : fetch;
    const tokenRes = await tokenFetch(doc.token_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: tokenParams.toString(),
      signal: AbortSignal.timeout(10000),
    });
    if (!tokenRes.ok) {
      const body = await tokenRes.text();
      console.error('OIDC token exchange failed:', tokenRes.status, body);
      return oidcError(res, pending.action, 'Token exchange failed');
    }
    const tokenData = await tokenRes.json();

    // Verify id_token — strict issuer + audience validation
    let payload;
    try {
      const { payload: p } = await jwtVerify(tokenData.id_token, jwks, {
        issuer: doc.issuer,
        audience: provider.client_id,
      });
      payload = p;
    } catch (err) {
      console.error('OIDC id_token verification failed:', err.message);
      return oidcError(res, pending.action, 'Token verification failed');
    }

    if (payload.nonce !== pending.nonce) {
      return oidcError(res, pending.action, 'Nonce mismatch — please try again');
    }

    const subject = payload.sub;
    const issuer = payload.iss;
    const email = payload.email || null;
    // Accept a boolean true or a stringified "true" — some IdPs emit the claim as a string.
    const emailVerified = payload.email_verified === true || payload.email_verified === 'true';

    // Require verified email for login flows (skip for link, and skip if provider opts out)
    if (!emailVerified && pending.action !== 'link' && provider.require_email_verified !== false) {
      return oidcError(res, pending.action, 'Your email address must be verified with this SSO provider');
    }

    // Enforce allowed_domains if configured — requires verified email for all flows including link
    if (provider.allowed_domains) {
      const allowed = provider.allowed_domains.split(',').map(d => d.trim().toLowerCase()).filter(Boolean);
      if (allowed.length > 0) {
        if (!email || (!emailVerified && provider.require_email_verified !== false)) {
          return oidcError(res, pending.action, 'A verified email address is required for this SSO provider');
        }
        const domain = email.split('@')[1]?.toLowerCase();
        if (!allowed.includes(domain)) {
          return oidcError(res, pending.action, 'Your email domain is not permitted for this SSO provider');
        }
      }
    }

    // ── Link action: add this identity to an already-authenticated account ────
    if (pending.action === 'link') {
      // Only for the user who started it, still signed in on this session, as reauth requires too.
      if (!pending.linkUserId || req.session.userId !== pending.linkUserId) {
        return oidcError(res, 'link', 'Link session invalid');
      }
      try {
        await client.query(
          `INSERT INTO user_identities (user_id, provider_id, issuer, subject, email, email_verified, last_used_at)
           VALUES ($1, $2, $3, $4, $5, $6, NOW())`,
          [pending.linkUserId, provider.id, issuer, subject, email, emailVerified]
        );
      } catch (err) {
        if (err.code === '23505') {
          return oidcError(res, 'link', 'This identity is already linked to another account');
        }
        throw err;
      }
      // Logged so a link shows in the admin's security log (#714).
      logAuthEvent('identity_linked', { userId: pending.linkUserId, username: req.session.username, ip: req.ip, success: true });
      return res.redirect('/?oidc_success=linked');
    }

    // ── Reauth action: the provider vouches again for the signed-in user ───────
    // Only for the identity linked to the user who started it, still signed in on this session.
    // Nothing else about the session changes.
    if (pending.action === 'reauth') {
      const { rows: [identity] } = await client.query(
        'SELECT user_id FROM user_identities WHERE issuer = $1 AND subject = $2',
        [issuer, subject]
      );
      if (!pending.reauthUserId || identity?.user_id !== pending.reauthUserId
          || req.session.userId !== pending.reauthUserId) {
        return oidcError(res, 'reauth', 'That sign-in is not linked to your account');
      }
      // The provider must have asked for credentials again: auth_time has to be there (max_age was
      // requested) and from after this flow began. A session the provider kept would carry an
      // older one, or none.
      const authTime = Number.isFinite(payload.auth_time) ? payload.auth_time * 1000 : null;
      if (!Number.isFinite(pending.startedAt) || authTime === null || authTime < pending.startedAt - REAUTH_CLOCK_SKEW_MS) {
        return oidcError(res, 'reauth', REAUTH_STALE_ERROR);
      }
      await client.query(
        'UPDATE user_identities SET last_used_at = NOW() WHERE issuer = $1 AND subject = $2',
        [issuer, subject]
      );
      recordOidcConfirmation(req.session, pending.reauthUserId, provider);
      await new Promise((resolve, reject) => req.session.save(err => err ? reject(err) : resolve()));
      return res.redirect('/?oidc_success=reauth');
    }

    // ── Login action: find or provision a MailFlow user ───────────────────────
    const existingId = await client.query(
      'SELECT user_id FROM user_identities WHERE issuer = $1 AND subject = $2',
      [issuer, subject]
    );

    if (existingId.rows.length) {
      // Known identity — look up the user and log in
      const userId = existingId.rows[0].user_id;
      const userRow = await client.query(
        'SELECT id, username, is_admin FROM users WHERE id = $1',
        [userId]
      );
      if (!userRow.rows.length) {
        return oidcError(res, 'login', 'Account not found');
      }
      const user = userRow.rows[0];

      // Re-evaluate admin status from group claim on every login (if configured)
      const adminFromClaim = resolveAdminFromClaim(payload, provider);
      if (adminFromClaim !== null && adminFromClaim !== user.is_admin) {
        await client.query('UPDATE users SET is_admin = $1 WHERE id = $2', [adminFromClaim, user.id]);
        user.is_admin = adminFromClaim;
      }

      await client.query(
        'UPDATE user_identities SET last_used_at = NOW() WHERE issuer = $1 AND subject = $2',
        [issuer, subject]
      );
      return finishSsoLogin(req, res, client, user, provider, tokenData.id_token);
    }

    // No existing identity — consult provisioning_mode
    const mode = provider.provisioning_mode;

    if (mode === 'disabled') {
      return oidcError(res, 'login', 'SSO login is not enabled for new users on this server');
    }

    if (mode === 'login_existing_only') {
      // A verified email is still required as a baseline assurance (opt-out via
      // require_email_verified), even when matching on a different claim.
      if (!email || (!emailVerified && provider.require_email_verified !== false)) {
        return oidcError(res, 'login', 'No account found. Contact your administrator.');
      }
      // Match ONLY on the canonical identity (users.username), via the admin-configured
      // login_match_claim (default 'email'). We deliberately do NOT fall back to matching any
      // owned email_accounts.email_address: proving control of an address that a user added as a
      // secondary mailbox must not log you in as that user (identity-confusion / account-takeover
      // risk with shared mailboxes).
      const matchValue = resolveLoginMatchValue(provider, payload, email);
      if (!matchValue) {
        return oidcError(res, 'login', 'No account found matching this identity. Contact your administrator.');
      }
      const { rows: [user] } = await client.query(
        'SELECT id, username, is_admin, username_confirmed FROM users WHERE username = $1',
        [matchValue]
      );
      if (!user) {
        return oidcError(res, 'login', 'No account found matching this identity. Contact your administrator.');
      }
      if (!user.username_confirmed) return refuseUnconfirmedMatch(req, res, user);

      // Evaluate admin status from group claim on first SSO link (if configured)
      const adminFromClaim = resolveAdminFromClaim(payload, provider);
      if (adminFromClaim !== null && adminFromClaim !== user.is_admin) {
        await client.query('UPDATE users SET is_admin = $1 WHERE id = $2', [adminFromClaim, user.id]);
        user.is_admin = adminFromClaim;
      }

      const { rows: [linkedRow] } = await client.query(
        `INSERT INTO user_identities (user_id, provider_id, issuer, subject, email, email_verified, last_used_at)
         VALUES ($1, $2, $3, $4, $5, $6, NOW())
         ON CONFLICT (issuer, subject) DO UPDATE SET last_used_at = NOW()
         RETURNING (xmax = 0) AS linked`,
        [user.id, provider.id, issuer, subject, email, emailVerified]
      );
      if (linkedRow?.linked) {
        logAuthEvent('identity_linked', { userId: user.id, username: user.username, ip: req.ip, success: true });
      }
      await maybeBackfillDisplayName(client, user.id, payload);
      return finishSsoLogin(req, res, client, user, provider, tokenData.id_token);
    }

    if (mode === 'open') {
      // Create a new MailFlow account from the SSO identity. An email is always
      // required; the *verified* requirement is opt-out via require_email_verified
      // (matching the login_existing_only and allowed_domains checks above).
      if (!email || (!emailVerified && provider.require_email_verified !== false)) {
        return oidcError(res, 'login', 'A verified email address is required to create an account via SSO');
      }
      await client.query('BEGIN');
      try {
        await client.query('SELECT pg_advisory_xact_lock(7936352)');
        // Reuse existing account if username (email) already taken
        const existingUser = await client.query(
          'SELECT id, username, is_admin, username_confirmed FROM users WHERE username = $1',
          [email.toLowerCase()]
        );
        const adminFromClaim = resolveAdminFromClaim(payload, provider);
        let user;
        if (existingUser.rows.length) {
          user = existingUser.rows[0];
          if (!user.username_confirmed) {
            await client.query('ROLLBACK');
            return refuseUnconfirmedMatch(req, res, user);
          }
          // Evaluate admin status from group claim on first SSO link (if configured)
          if (adminFromClaim !== null && adminFromClaim !== user.is_admin) {
            await client.query('UPDATE users SET is_admin = $1 WHERE id = $2', [adminFromClaim, user.id]);
            user = { ...user, is_admin: adminFromClaim };
          }
        } else {
          const countRow = await client.query('SELECT COUNT(*) AS count FROM users');
          const isFirstUser = parseInt(countRow.rows[0].count) === 0;
          // Admin is granted ONLY via a verified group claim — never via the
          // "first user" bootstrap for SSO-provisioned accounts. Otherwise, if a
          // provider were ever enabled before a local admin exists, the first
          // external SSO login would silently become admin. The initial admin must
          // be created through local registration.
          const isAdmin = adminFromClaim === true;
          const newUser = await client.query(
            'INSERT INTO users (username, password_hash, is_admin, ai_enabled, username_confirmed) VALUES ($1, NULL, $2, $3, true) RETURNING id, username, is_admin',
            [email.toLowerCase(), isAdmin, await aiEnabledForNewUser(client)]
          );
          user = newUser.rows[0];
          if (isFirstUser) {
            await client.query(
              `INSERT INTO system_settings (key, value, updated_at) VALUES ('registration_open', 'false', NOW())
               ON CONFLICT (key) DO UPDATE SET value = 'false', updated_at = NOW()`
            );
          }
        }
        const { rows: [linkedRow] } = await client.query(
          `INSERT INTO user_identities (user_id, provider_id, issuer, subject, email, email_verified, last_used_at)
           VALUES ($1, $2, $3, $4, $5, $6, NOW())
           ON CONFLICT (issuer, subject) DO UPDATE SET last_used_at = NOW()
           RETURNING (xmax = 0) AS linked`,
          [user.id, provider.id, issuer, subject, email, emailVerified]
        );
        await maybeBackfillDisplayName(client, user.id, payload);
        await client.query('COMMIT');
        if (linkedRow?.linked) {
          logAuthEvent('identity_linked', { userId: user.id, username: user.username, ip: req.ip, success: true });
        }
        return finishSsoLogin(req, res, client, user, provider, tokenData.id_token);
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      }
    }

    return oidcError(res, 'login', 'Unknown provisioning configuration');
  } catch (err) {
    console.error('OIDC callback error:', err.message);
    return oidcError(res, pending?.action || 'login', 'Authentication failed. Please try again.');
  } finally {
    client.release();
  }
});
