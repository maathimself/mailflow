import { Router } from 'express';
import { query } from '../services/db.js';
import { findOwnedAccount } from '../services/ownership.js';
import { requireAuth } from '../middleware/auth.js';
import { getConnectionPolicy } from '../services/connectionPolicy.js';
import { resolveForConnection, validateHost } from '../services/hostValidation.js';
import { decrypt } from '../services/encryption.js';
import { consume, reset } from '../services/rateLimiter.js';
import {
  withSieve, SieveError, scriptNameError, SIEVE_DEFAULT_PORT, MAX_SCRIPT_BYTES,
} from '../services/manageSieve.js';

// Server filters (#374): the Sieve scripts an account's mail server runs on delivery, managed over
// ManageSieve. The connection is made for the signed-in owner of the account only, with the same
// host, port and TLS rules as its IMAP connection, and the IMAP login. API tokens cannot reach
// these routes (they are not in the token allowlist).

const router = Router();
router.use(requireAuth);

// A user's Sieve requests in flight. Each opens a connection to a mail server, so a burst of them
// (a script editor saving in a loop, say) is refused instead of queued up against that server.
const MAX_IN_FLIGHT_PER_USER = 3;
const inFlight = new Map();

const ACCOUNT_COLUMNS = 'id, user_id, protocol, oauth_provider, imap_host, imap_tls, imap_skip_tls_verify, auth_user, auth_pass, sieve_host, sieve_port';

function portAllowed(port, policy) {
  if (port === SIEVE_DEFAULT_PORT) return true;
  // As for IMAP and SMTP ports: opted into by the admin, or by the operator's private-host switch.
  return policy.allowNonstandardPorts || process.env.ALLOW_PRIVATE_IMAP_HOSTS === 'true';
}

class Unavailable extends Error {
  constructor(reason, message) {
    super(message);
    this.reason = reason;
  }
}

function settingsOf(account) {
  return {
    host: account.sieve_host || null,
    port: account.sieve_port || null,
    defaultHost: account.imap_host || '',
    defaultPort: SIEVE_DEFAULT_PORT,
  };
}

// Where and how to connect for this account, after the same checks its IMAP connection passes.
async function connectionFor(account) {
  if (account.protocol !== 'imap') throw new Unavailable('not_imap', 'Server filters need an IMAP account.');
  if (account.oauth_provider) {
    throw new Unavailable('oauth', 'Server filters need an account that signs in with a password. Accounts that sign in with Google or Microsoft cannot use them.');
  }
  if (!account.auth_pass) throw new Unavailable('no_password', 'This account has no stored password.');
  const policy = await getConnectionPolicy();
  const host = String(account.sieve_host || account.imap_host || '').trim();
  const port = account.sieve_port || SIEVE_DEFAULT_PORT;
  if (!host) throw new Unavailable('host', 'This account has no server address.');
  if (!portAllowed(port, policy)) {
    throw new Unavailable('port', `Port ${port} is not allowed on this server. An admin can allow other ports, or use the standard port ${SIEVE_DEFAULT_PORT}.`);
  }
  let resolved;
  try {
    resolved = await resolveForConnection(host, { allowPrivate: policy.allowPrivateHosts });
  } catch (err) {
    throw new Unavailable('host', err.message);
  }
  return {
    target: { host: resolved.host, servername: resolved.servername, lookup: resolved.lookup, port },
    auth: { user: account.auth_user, pass: decrypt(account.auth_pass) },
    options: {
      rejectUnauthorized: !(policy.allowInsecureTls && account.imap_skip_tls_verify),
      // The password goes out unencrypted only where the account's IMAP already may: the admin
      // allows insecure connections and the account's IMAP is not TLS-only (as makeClientCfg).
      // A TLS-only account never falls back, even if STARTTLS is missing or stripped.
      allowPlaintext: !!(policy.allowInsecureTls && !account.imap_tls),
    },
  };
}

const REASON_MESSAGES = {
  connect: 'Could not connect to the mail server\'s Sieve service. Check that it offers ManageSieve on this host and port.',
  timeout: 'The mail server\'s Sieve service did not answer in time.',
  tls: 'The secure connection to the Sieve service failed.',
  no_tls: 'The Sieve service does not offer a secure connection, and plain-text connections are not allowed on this server.',
  auth: 'The Sieve service did not accept this account\'s login.',
  no_plain: 'The Sieve service does not accept password sign-in.',
  protocol: 'The Sieve service sent a reply MailFlow could not read.',
  too_large: 'The script is larger than MailFlow can handle (1 MB).',
};

function cleanMessage(msg) {
  return String(msg || '').replace(/\r\n/g, '\n').trim().slice(0, 4000);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
router.param('accountId', (req, res, next, id) => (UUID_RE.test(id) ? next() : res.status(404).json({ error: 'Account not found' })));

// Runs fn(session, account) for the signed-in owner's account. Resolves to { value } when fn ran,
// or { status, body } for the answer to send instead: no account, unavailable, the server's
// refusal, or a connection failure.
async function runSieve(req, fn) {
  const userId = req.session.userId;
  const count = inFlight.get(userId) || 0;
  if (count >= MAX_IN_FLIGHT_PER_USER) {
    return { status: 429, body: { error: 'Too many server filter requests at once. Try again in a moment.' } };
  }
  inFlight.set(userId, count + 1);
  try {
    const account = await findOwnedAccount(userId, req.params.accountId, { columns: ACCOUNT_COLUMNS });
    if (!account) return { status: 404, body: { error: 'Account not found' } };
    let conn;
    try {
      conn = await connectionFor(account);
    } catch (err) {
      if (err instanceof Unavailable) return { status: 409, body: { error: err.message, reason: err.reason }, account };
      throw err;
    }
    const value = await withSieve(conn.target, conn.auth, conn.options, session => fn(session, account));
    return { value, account };
  } catch (err) {
    if (err instanceof SieveError) {
      if (err.code === 'no') {
        const status = err.responseCode === 'NONEXISTENT' ? 404 : 409;
        return { status, body: { error: cleanMessage(err.message), responseCode: err.responseCode } };
      }
      console.warn(`Sieve request failed for account ${req.params.accountId}: ${err.code} ${err.message}`);
      return { status: 502, body: { error: REASON_MESSAGES[err.code] || 'The Sieve request failed.', reason: err.code, detail: cleanMessage(err.message) } };
    }
    console.error('Sieve route error:', err.message);
    return { status: 500, body: { error: 'Internal server error' } };
  } finally {
    const left = (inFlight.get(userId) || 1) - 1;
    if (left > 0) inFlight.set(userId, left); else inFlight.delete(userId);
  }
}

// What fn returns when the answer is not a plain 200 with its value.
const REPLY = Symbol('reply');
const reply = (status, body) => ({ [REPLY]: true, status, body });

// For the routes below: send fn's value as JSON, or the error answer.
async function answer(req, res, fn) {
  const out = await runSieve(req, fn);
  if (out.status) return res.status(out.status).json(out.body);
  if (out.value?.[REPLY]) return res.status(out.value.status).json(out.value.body);
  return res.json(out.value);
}

function nameFrom(value, res) {
  const err = scriptNameError(value);
  if (err) { res.status(400).json({ error: err }); return null; }
  return value;
}

function contentFrom(value, res) {
  if (typeof value !== 'string') { res.status(400).json({ error: 'content must be a string' }); return null; }
  if (Buffer.byteLength(value, 'utf8') > MAX_SCRIPT_BYTES) {
    res.status(413).json({ error: 'A script can be at most 1 MB.' });
    return null;
  }
  return value;
}

// The account's scripts, or why they cannot be reached. 200 for an owned account either way, so the
// settings page can show the reason next to the connection settings.
router.get('/:accountId', async (req, res) => {
  try {
    const out = await runSieve(req, async (session) => ({
      scripts: await session.listScripts(),
      capabilities: {
        implementation: session.capabilities.implementation,
        extensions: session.capabilities.sieve,
        version: session.capabilities.version,
      },
    }));
    if (out.status === 404 && !out.body.responseCode) return res.status(404).json(out.body);
    if (out.status === 429 || out.status === 500) return res.status(out.status).json(out.body);
    const account = out.account || await findOwnedAccount(req.session.userId, req.params.accountId, { columns: ACCOUNT_COLUMNS });
    const settings = settingsOf(account);
    if (out.status) {
      return res.json({ available: false, reason: out.body.reason || 'refused', message: out.body.error, detail: out.body.detail || '', settings });
    }
    return res.json({ available: true, ...out.value, settings });
  } catch (err) {
    console.error('GET /sieve error:', err.message);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// Where to reach the Sieve service when it is not the IMAP host on port 4190. Empty values go back
// to the defaults. Checked as the IMAP host and port are when they are saved.
router.put('/:accountId/settings', async (req, res) => {
  try {
    const account = await findOwnedAccount(req.session.userId, req.params.accountId, { columns: ACCOUNT_COLUMNS });
    if (!account) return res.status(404).json({ error: 'Account not found' });
    const policy = await getConnectionPolicy();
    const rawHost = req.body?.host;
    const rawPort = req.body?.port;
    let host = null;
    let port = null;
    if (rawHost !== null && rawHost !== undefined && String(rawHost).trim() !== '') {
      host = String(rawHost).trim();
      if (host.length > 255) return res.status(400).json({ error: 'The host name is too long.' });
      const err = await validateHost(host, { allowPrivate: policy.allowPrivateHosts });
      if (err) return res.status(400).json({ error: `Sieve: ${err}` });
    }
    if (rawPort !== null && rawPort !== undefined && String(rawPort).trim() !== '') {
      const n = Number(rawPort);
      if (!Number.isInteger(n) || n < 1 || n > 65535) return res.status(400).json({ error: `Port ${rawPort} is not a valid port number` });
      if (!portAllowed(n, policy)) return res.status(400).json({ error: `Port ${n} is not allowed. Allowed: ${SIEVE_DEFAULT_PORT}` });
      port = n === SIEVE_DEFAULT_PORT ? null : n;
    }
    if (host && account.imap_host && host.toLowerCase() === String(account.imap_host).trim().toLowerCase()) host = null;
    // The saved mailbox password is what signs in there, so another server takes it entered again.
    if (host && host.toLowerCase() !== String(account.sieve_host || '').trim().toLowerCase() && account.auth_pass && !account.oauth_provider) {
      const needed = { error: 'Enter the account password to use another server', code: 'password_required' };
      const password = req.body?.password;
      if (typeof password !== 'string' || !password) return res.status(400).json(needed);
      const limitKey = `sieve-host:${req.session.userId}`;
      const limit = await consume(limitKey, 5, 15 * 60 * 1000);
      if (limit.limited) {
        res.setHeader('Retry-After', Math.max(1, Math.ceil(limit.resetMs / 1000)));
        return res.status(429).json({ error: 'Too many attempts. Try again later.' });
      }
      if (password !== decrypt(account.auth_pass)) return res.status(400).json({ ...needed, error: 'That is not the password saved for this account' });
      await reset(limitKey);
    }
    const { rowCount } = await query(
      `UPDATE email_accounts SET sieve_host = $1, sieve_port = $2 WHERE id = $3 AND user_id = $4
         AND auth_pass IS NOT DISTINCT FROM $5 AND imap_host IS NOT DISTINCT FROM $6 AND sieve_host IS NOT DISTINCT FROM $7`,
      [host, port, account.id, req.session.userId, account.auth_pass ?? null, account.imap_host ?? null, account.sieve_host ?? null]
    );
    if (!rowCount) return res.status(409).json({ error: 'The account was changed meanwhile. Try again.' });
    return res.json({ settings: settingsOf({ ...account, sieve_host: host, sieve_port: port }) });
  } catch (err) {
    console.error('PUT /sieve settings error:', err.message);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/:accountId/script', async (req, res) => {
  const name = nameFrom(req.query.name, res);
  if (name === null) return;
  await answer(req, res, async (session) => ({ name, content: await session.getScript(name) }));
});

// Saves a script (new or existing). The server checks it first: a script it refuses is not stored,
// and its error comes back as { ok: false, message }. activate: true also makes it the active one.
router.put('/:accountId/script', async (req, res) => {
  const name = nameFrom(req.body?.name, res);
  if (name === null) return;
  const content = contentFrom(req.body?.content, res);
  if (content === null) return;
  const activate = req.body?.activate === true;
  await answer(req, res, async (session) => {
    const result = await session.putScript(name, content);
    if (!result.ok) {
      const message = cleanMessage(result.message);
      return reply(422, { ok: false, message, error: message });
    }
    // Saved but not activated (the server refused SETACTIVE): still a save, so say both.
    let activateError = '';
    if (activate) {
      try {
        await session.setActive(name);
      } catch (err) {
        if (!(err instanceof SieveError) || err.code !== 'no') throw err;
        activateError = cleanMessage(err.message);
      }
    }
    return { ok: true, warnings: cleanMessage(result.warnings), activateError, scripts: await session.listScripts() };
  });
});

router.post('/:accountId/check', async (req, res) => {
  const content = contentFrom(req.body?.content, res);
  if (content === null) return;
  await answer(req, res, async (session) => {
    if (!session.capabilities?.version) {
      return { ok: null, message: 'This server cannot check a script without saving it.', warnings: '' };
    }
    const result = await session.checkScript(content);
    return { ok: result.ok, message: cleanMessage(result.message), warnings: cleanMessage(result.warnings) };
  });
});

// Makes one script the active one, or none ({ name: null }): the server runs only the active one.
router.post('/:accountId/active', async (req, res) => {
  const raw = req.body?.name;
  let name = '';
  if (raw !== null && raw !== undefined && raw !== '') {
    name = nameFrom(raw, res);
    if (name === null) return;
  }
  await answer(req, res, async (session) => {
    await session.setActive(name);
    return { scripts: await session.listScripts() };
  });
});

router.post('/:accountId/rename', async (req, res) => {
  const from = nameFrom(req.body?.from, res);
  if (from === null) return;
  const to = nameFrom(req.body?.to, res);
  if (to === null) return;
  if (from === to) return res.status(400).json({ error: 'The new name is the same as the old one.' });
  await answer(req, res, async (session) => {
    await session.renameScript(from, to);
    return { scripts: await session.listScripts() };
  });
});

router.delete('/:accountId/script', async (req, res) => {
  const name = nameFrom(req.query.name, res);
  if (name === null) return;
  await answer(req, res, async (session) => {
    await session.deleteScript(name);
    return { scripts: await session.listScripts() };
  });
});

export default router;
