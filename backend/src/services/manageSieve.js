// A ManageSieve client (RFC 5804, #374): list, read, check, upload, activate, rename and delete the
// Sieve scripts a mail server runs on delivery. One short-lived connection per request; nothing is
// cached or kept open.
//
// The socket only ever reaches addresses the caller has already validated (resolveForConnection
// in hostValidation.js): it is handed a pinned lookup, as the IMAP client is. The password goes
// out only after STARTTLS, unless the caller explicitly allows a plain-text session (the admin's
// "Allow insecure TLS"). Everything read from the server is bounded: a line, a string, a script
// and the whole response each have a size cap, and every step has a deadline.

import net from 'node:net';
import tls from 'node:tls';
import crypto from 'node:crypto';

export const SIEVE_DEFAULT_PORT = 4190;
// Dovecot's default sieve_max_script_size is 1 MiB; a little headroom for other servers.
export const MAX_SCRIPT_BYTES = 1024 * 1024;
const MAX_RESPONSE_BYTES = MAX_SCRIPT_BYTES + 64 * 1024;
const MAX_LINE_BYTES = 64 * 1024;
const MAX_RESPONSE_LINES = 10_000;
const MAX_QUEUED_RESPONSES = 4;
const MAX_SCRIPTS = 1000;
const CONNECT_TIMEOUT_MS = 10_000;
const COMMAND_TIMEOUT_MS = 20_000;
// RFC 5804 §1.6: script names are UTF-8 without control characters. Servers add their own limits
// (Dovecot refuses '/' and names over 255 bytes); these are the ones every server shares.
export const MAX_SCRIPT_NAME_LENGTH = 128;

export class SieveError extends Error {
  // code: 'connect' | 'timeout' | 'tls' | 'no_tls' | 'auth' | 'no_plain' | 'protocol' | 'too_large' | 'no'
  // responseCode: the server's bracketed code on a NO reply, upper-cased (e.g. 'ACTIVE', 'NONEXISTENT')
  constructor(code, message, { responseCode = null, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'SieveError';
    this.code = code;
    this.responseCode = responseCode;
  }
}

export function scriptNameError(name) {
  if (typeof name !== 'string' || !name.length) return 'Enter a script name.';
  if ([...name].length > MAX_SCRIPT_NAME_LENGTH) return `A script name can be at most ${MAX_SCRIPT_NAME_LENGTH} characters.`;
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is refused
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(name)) return 'A script name cannot contain control characters.';
  if (name !== name.trim()) return 'A script name cannot start or end with a space.';
  return null;
}

// ── Wire format ────────────────────────────────────────────────────────────────────────────────

// A string argument: quoted when short and plain, otherwise a non-synchronizing literal ({n+}),
// which every server accepts (RFC 5804 §4) and which carries any bytes, including quotes and CRLF.
export function encodeString(value) {
  const s = String(value);
  if (s.length <= 1024 && !/["\\\r\n\0]/.test(s)) return `"${s}"`;
  return `{${Buffer.byteLength(s, 'utf8')}+}\r\n${s}`;
}

// A server response's final line → { status, code, message }, or null for a data line.
function finalOf(tokens) {
  const first = tokens[0];
  if (!first || typeof first !== 'object' || Array.isArray(first)) return null;
  const word = first.atom.toUpperCase();
  if (word !== 'OK' && word !== 'NO' && word !== 'BYE') return null;
  let i = 1;
  let code = null;
  if (Array.isArray(tokens[i])) {
    const list = tokens[i];
    code = {
      name: list[0] && typeof list[0] === 'object' && !Array.isArray(list[0]) ? list[0].atom.toUpperCase() : '',
      args: list.slice(1),
    };
    i++;
  }
  const message = typeof tokens[i] === 'string' ? tokens[i] : '';
  return { status: word, code, message };
}

// Turns the bytes a server sends into responses, incrementally: completed lines are kept, the
// bytes of the line in progress are joined only when it can have finished (a line break arrived,
// or the literal it waits for is complete), and every response is capped in bytes and lines. A
// server that drips bytes therefore costs linear work, not a re-parse of everything per packet.
// Completed responses are { lines, status, code, message }, where lines are the data lines before
// the final OK/NO/BYE, each an array of tokens (strings for quoted/literal strings, { atom } for
// atoms, nested arrays for parenthesised lists such as a response code's arguments).
export class ResponseReader {
  constructor() {
    this.chunks = [];
    this.size = 0;      // bytes in chunks: the line in progress
    this.need = 0;      // a literal in progress completes at this many bytes
    this.lines = [];    // completed data lines of the response in progress
    this.bytes = 0;     // bytes of the response in progress
    this.ready = [];
  }

  push(chunk) {
    this.bytes += chunk.length;
    if (this.bytes > MAX_RESPONSE_BYTES) throw new SieveError('too_large', 'The Sieve server sent more data than expected');
    this.chunks.push(chunk);
    this.size += chunk.length;
    if (this.need ? this.size < this.need : !chunk.includes(0x0a)) return;
    this._parse();
  }

  _parse() {
    const buf = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks, this.size);
    let pos = 0;
    let completed = false;
    this.need = 0;
    for (;;) {
      const hint = {};
      const line = parseLine(buf, pos, hint);
      if (line === null) { if (hint.need) this.need = hint.need - pos; break; }
      pos = line.end;
      const final = finalOf(line.tokens);
      if (final) {
        this.ready.push({ lines: this.lines, ...final });
        if (this.ready.length > MAX_QUEUED_RESPONSES) throw new SieveError('protocol', 'The Sieve server sent responses nobody asked for');
        this.lines = [];
        completed = true;
      } else {
        this.lines.push(line.tokens);
        if (this.lines.length > MAX_RESPONSE_LINES) throw new SieveError('too_large', 'The Sieve server sent more lines than expected');
      }
    }
    const rest = Buffer.from(buf.subarray(pos));
    this.chunks = rest.length ? [rest] : [];
    this.size = rest.length;
    if (completed) this.bytes = rest.length;
  }
}

// Parses the first complete response in buf (tests and one-shot use). null while incomplete.
export function parseResponse(buf) {
  const reader = new ResponseReader();
  reader.push(buf);
  return reader.ready[0] || null;
}

function parseLine(buf, start, hint = {}) {
  const tokens = [];
  const stack = [tokens];
  let pos = start;
  const lineStart = start;
  let literalBytes = 0; // script text inside literals does not count towards the line cap
  for (;;) {
    if (pos >= buf.length) return null;
    const ch = buf[pos];
    if (ch === 0x0d) {
      if (pos + 1 >= buf.length) return null;
      if (buf[pos + 1] !== 0x0a) throw new SieveError('protocol', 'Malformed line ending from the Sieve server');
      if (stack.length !== 1) throw new SieveError('protocol', 'Unbalanced list in the Sieve server response');
      return { tokens, end: pos + 2 };
    }
    if (ch === 0x0a) {
      if (stack.length !== 1) throw new SieveError('protocol', 'Unbalanced list in the Sieve server response');
      return { tokens, end: pos + 1 };
    }
    if (pos - lineStart - literalBytes > MAX_LINE_BYTES) {
      throw new SieveError('too_large', 'A line from the Sieve server is too long');
    }
    const top = stack[stack.length - 1];
    if (ch === 0x20) { pos++; continue; }
    if (ch === 0x28) { const list = []; top.push(list); stack.push(list); pos++; continue; }
    if (ch === 0x29) {
      if (stack.length === 1) throw new SieveError('protocol', 'Unbalanced list in the Sieve server response');
      stack.pop(); pos++; continue;
    }
    if (ch === 0x22) {
      const chunks = [];
      let i = pos + 1;
      let segStart = i;
      for (;;) {
        if (i >= buf.length) return null;
        const c = buf[i];
        if (c === 0x5c) {
          if (i + 1 >= buf.length) return null;
          chunks.push(buf.subarray(segStart, i));
          chunks.push(buf.subarray(i + 1, i + 2));
          i += 2; segStart = i; continue;
        }
        if (c === 0x22) { chunks.push(buf.subarray(segStart, i)); break; }
        if (c === 0x0d || c === 0x0a) throw new SieveError('protocol', 'Line break inside a quoted string from the Sieve server');
        if (i - pos > MAX_LINE_BYTES) throw new SieveError('too_large', 'A string from the Sieve server is too long');
        i++;
      }
      top.push(Buffer.concat(chunks).toString('utf8'));
      pos = i + 1;
      continue;
    }
    if (ch === 0x7b) {
      const close = buf.indexOf(0x7d, pos);
      if (close === -1) { if (buf.length - pos > 32) throw new SieveError('protocol', 'Malformed literal from the Sieve server'); return null; }
      const spec = buf.subarray(pos + 1, close).toString('latin1');
      const m = /^(\d{1,10})\+?$/.exec(spec);
      if (!m) throw new SieveError('protocol', 'Malformed literal from the Sieve server');
      const size = Number(m[1]);
      if (size > MAX_SCRIPT_BYTES) throw new SieveError('too_large', 'The script on the server is larger than MailFlow can open');
      let dataStart = close + 1;
      if (dataStart >= buf.length) return null;
      if (buf[dataStart] === 0x0d) { if (dataStart + 1 >= buf.length) return null; dataStart += 2; }
      else if (buf[dataStart] === 0x0a) dataStart += 1;
      else throw new SieveError('protocol', 'Malformed literal from the Sieve server');
      if (dataStart + size > buf.length) { hint.need = dataStart + size; return null; }
      top.push(buf.subarray(dataStart, dataStart + size).toString('utf8'));
      literalBytes += dataStart + size - pos;
      pos = dataStart + size;
      continue;
    }
    // Atom: anything up to a space, bracket, quote or line end.
    let i = pos;
    while (i < buf.length && ![0x20, 0x28, 0x29, 0x22, 0x0d, 0x0a, 0x7b].includes(buf[i])) i++;
    if (i >= buf.length) return null;
    top.push({ atom: buf.subarray(pos, i).toString('utf8') });
    pos = i;
  }
}

// The capability lines of a greeting or CAPABILITY reply → a plain object.
export function parseCapabilities(lines) {
  const caps = { implementation: '', sieve: [], sasl: [], starttls: false, version: '', maxRedirects: null };
  for (const tokens of lines) {
    const name = typeof tokens[0] === 'string' ? tokens[0].toUpperCase() : '';
    const value = typeof tokens[1] === 'string' ? tokens[1] : '';
    if (name === 'IMPLEMENTATION') caps.implementation = value;
    else if (name === 'SIEVE') caps.sieve = value.split(/\s+/).filter(Boolean);
    else if (name === 'SASL') caps.sasl = value.split(/\s+/).filter(Boolean).map(s => s.toUpperCase());
    else if (name === 'STARTTLS') caps.starttls = true;
    else if (name === 'VERSION') caps.version = value;
    else if (name === 'MAXREDIRECTS') caps.maxRedirects = Number(value) || null;
  }
  return caps;
}

// ── Connection ─────────────────────────────────────────────────────────────────────────────────

class Session {
  constructor(socket) {
    this.socket = socket;
    this.reader = new ResponseReader();
    this.waiter = null;
    this.closed = false;
    this.capabilities = null;
    this._attach(socket);
  }

  _attach(socket) {
    socket.on('data', chunk => {
      try {
        this.reader.push(chunk);
      } catch (err) {
        this._fail(err);
        this.destroy();
        return;
      }
      this._pump();
    });
    socket.on('error', err => this._fail(new SieveError('connect', `Sieve connection error: ${err.message}`, { cause: err })));
    socket.on('close', () => { this.closed = true; this._fail(new SieveError('connect', 'The Sieve server closed the connection')); });
  }

  _pump() {
    if (!this.waiter || !this.reader.ready.length) return;
    const parsed = this.reader.ready.shift();
    const { resolve, timer } = this.waiter;
    this.waiter = null;
    clearTimeout(timer);
    resolve(parsed);
  }

  _fail(err) {
    if (this.waiter) {
      const { reject, timer } = this.waiter;
      this.waiter = null;
      clearTimeout(timer);
      reject(err);
    }
  }

  read(timeoutMs = COMMAND_TIMEOUT_MS) {
    if (this.waiter) return Promise.reject(new SieveError('protocol', 'Concurrent Sieve commands'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiter = null;
        reject(new SieveError('timeout', 'The Sieve server did not answer in time'));
        this.destroy();
      }, timeoutMs);
      this.waiter = { resolve, reject, timer };
      this._pump();
      if (this.closed && this.waiter) this._fail(new SieveError('connect', 'The Sieve server closed the connection'));
    });
  }

  async command(line, { allowNo = false } = {}) {
    if (this.closed) throw new SieveError('connect', 'The Sieve server closed the connection');
    this.socket.write(line + '\r\n');
    const res = await this.read();
    if (res.status === 'BYE') {
      this.destroy();
      throw new SieveError('connect', res.message || 'The Sieve server ended the session');
    }
    if (res.status === 'NO' && !allowNo) {
      throw new SieveError('no', res.message || 'The Sieve server refused the request', { responseCode: res.code?.name || null });
    }
    return res;
  }

  async listScripts() {
    const res = await this.command('LISTSCRIPTS');
    const scripts = [];
    for (const tokens of res.lines.slice(0, MAX_SCRIPTS)) {
      if (typeof tokens[0] !== 'string') continue;
      const active = tokens[1] && typeof tokens[1] === 'object' && !Array.isArray(tokens[1]) && tokens[1].atom.toUpperCase() === 'ACTIVE';
      scripts.push({ name: tokens[0], active: !!active });
    }
    return scripts;
  }

  async getScript(name) {
    const res = await this.command(`GETSCRIPT ${encodeString(name)}`);
    const tokens = res.lines[0];
    if (!tokens || typeof tokens[0] !== 'string') throw new SieveError('protocol', 'The Sieve server sent no script');
    return tokens[0];
  }

  // Returns { ok, message, warnings } — a NO here is the server's verdict on the script, not a failure.
  async checkScript(content) {
    const res = await this.command(`CHECKSCRIPT ${encodeString(content)}`, { allowNo: true });
    return verdict(res);
  }

  async putScript(name, content) {
    const res = await this.command(`PUTSCRIPT ${encodeString(name)} ${encodeString(content)}`, { allowNo: true });
    return verdict(res);
  }

  async setActive(name) {
    await this.command(`SETACTIVE ${encodeString(name || '')}`);
  }

  async deleteScript(name) {
    await this.command(`DELETESCRIPT ${encodeString(name)}`);
  }

  async renameScript(oldName, newName) {
    if (this.capabilities?.version) {
      await this.command(`RENAMESCRIPT ${encodeString(oldName)} ${encodeString(newName)}`);
      return;
    }
    // Pre-RFC servers (no VERSION capability) have no RENAMESCRIPT: copy, move the active flag
    // across, then delete the old one.
    const scripts = await this.listScripts();
    if (scripts.some(s => s.name === newName)) throw new SieveError('no', 'A script with that name already exists', { responseCode: 'ALREADYEXISTS' });
    const wasActive = scripts.find(s => s.name === oldName)?.active;
    const content = await this.getScript(oldName);
    const put = await this.putScript(newName, content);
    if (!put.ok) throw new SieveError('no', put.message || 'The Sieve server refused the copy');
    // If a later step fails, put things back as they were (best effort) so the user is not left
    // with two copies or a moved active flag behind an error.
    try {
      if (wasActive) await this.setActive(newName);
      await this.deleteScript(oldName);
    } catch (err) {
      if (!this.closed) {
        try {
          if (wasActive) await this.setActive(oldName);
          await this.deleteScript(newName);
        } catch { /* the error below is what the user needs to see */ }
      }
      throw err;
    }
  }

  async logout() {
    if (this.closed) return;
    try {
      this.socket.write('LOGOUT\r\n');
      await this.read(3000);
    } catch { /* the session is over either way */ }
    this.destroy();
  }

  destroy() {
    this.closed = true;
    try { this.socket.destroy(); } catch { /* already gone */ }
  }
}

function verdict(res) {
  if (res.status === 'OK') {
    const warnings = res.code?.name === 'WARNINGS' ? res.message : '';
    return { ok: true, message: '', warnings };
  }
  return { ok: false, message: res.message || 'The server refused the script.', warnings: '', responseCode: res.code?.name || null };
}

function plainAuth(user, pass) {
  return Buffer.from(`\0${user}\0${pass}`, 'utf8').toString('base64');
}

function openSocket({ host, port, lookup }, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port, ...(lookup ? { lookup, autoSelectFamily: true, autoSelectFamilyAttemptTimeout: 1000 } : {}) });
    const timer = setTimeout(() => { socket.destroy(); reject(new SieveError('timeout', 'Could not reach the Sieve server in time')); }, timeoutMs);
    socket.once('connect', () => { clearTimeout(timer); socket.removeAllListeners('error'); resolve(socket); });
    socket.once('error', err => { clearTimeout(timer); reject(new SieveError('connect', `Could not connect to the Sieve server: ${err.message}`, { cause: err })); });
  });
}

function upgrade(socket, { servername, rejectUnauthorized }) {
  return new Promise((resolve, reject) => {
    const secure = tls.connect({ socket, ...(servername ? { servername } : {}), rejectUnauthorized });
    const timer = setTimeout(() => { secure.destroy(); reject(new SieveError('timeout', 'The TLS handshake with the Sieve server timed out')); }, CONNECT_TIMEOUT_MS);
    secure.once('secureConnect', () => { clearTimeout(timer); secure.removeAllListeners('error'); resolve(secure); });
    secure.once('error', err => { clearTimeout(timer); reject(new SieveError('tls', `TLS with the Sieve server failed: ${err.message}`, { cause: err })); });
  });
}

// target: { host, port, servername, lookup } — host/servername/lookup from resolveForConnection.
// auth: { user, pass }. options: { rejectUnauthorized = true, allowPlaintext = false, connectTimeoutMs }.
// RFC 5804 §2.2: after STARTTLS the server sends its capabilities again, unprompted. Not every
// server does (Apache James sends them before the TLS handshake and never again), so a server
// that speaks RFC 5804 (VERSION) is asked with CAPABILITY instead, and a tagged NOOP then marks
// where its answers end: whether or not unprompted capabilities came first, every response
// before the NOOP's is a capability listing, and the last one wins. A pre-RFC server has no NOOP,
// so for it the unprompted listing is awaited as before.
async function capabilitiesAfterTls(session, before) {
  if (!before.version) {
    const after = await session.read();
    if (after.status !== 'OK') throw new SieveError('tls', after.message || 'The Sieve server refused the session after TLS');
    return parseCapabilities(after.lines);
  }
  let caps = parseCapabilities((await session.command('CAPABILITY')).lines);
  const tag = `mailflow-${crypto.randomBytes(6).toString('hex')}`;
  session.socket.write(`NOOP ${encodeString(tag)}\r\n`);
  for (let i = 0; i < 3; i++) {
    const res = await session.read();
    if (res.code?.name === 'TAG' && res.code.args[0] === tag) return caps;
    if (res.status !== 'OK') throw new SieveError('tls', res.message || 'The Sieve server refused the session after TLS');
    if (res.lines.length) caps = parseCapabilities(res.lines);
  }
  throw new SieveError('protocol', 'The Sieve server sent unexpected responses after TLS');
}

export async function openSieve(target, auth, { rejectUnauthorized = true, allowPlaintext = false, connectTimeoutMs = CONNECT_TIMEOUT_MS } = {}) {
  const connectHost = target.lookup && target.servername ? target.servername : target.host;
  const raw = await openSocket({ host: connectHost, port: target.port, lookup: target.lookup }, connectTimeoutMs);
  let session = new Session(raw);
  try {
    const greeting = await session.read(connectTimeoutMs);
    if (greeting.status !== 'OK') throw new SieveError('connect', greeting.message || 'The Sieve server refused the connection');
    let caps = parseCapabilities(greeting.lines);
    if (caps.starttls) {
      await session.command('STARTTLS');
      // Hand the raw socket to TLS: the plain-text session stops reading it.
      raw.removeAllListeners('data');
      raw.removeAllListeners('error');
      raw.removeAllListeners('close');
      const secure = await upgrade(raw, { servername: target.servername, rejectUnauthorized });
      // A new session: anything the server sent in plain text after its OK is dropped, never
      // trusted (Apache James, at Purelymail for one, sends its capabilities there).
      session = new Session(secure);
      caps = await capabilitiesAfterTls(session, caps);
    } else if (!allowPlaintext) {
      throw new SieveError('no_tls', 'The Sieve server does not offer STARTTLS, and plain-text connections are not allowed');
    }
    session.capabilities = caps;
    if (!caps.sasl.includes('PLAIN')) {
      throw new SieveError('no_plain', 'The Sieve server does not accept password sign-in (SASL PLAIN)');
    }
    const res = await session.command(`AUTHENTICATE "PLAIN" ${encodeString(plainAuth(auth.user, auth.pass))}`, { allowNo: true });
    if (res.status !== 'OK') throw new SieveError('auth', res.message || 'The Sieve server did not accept the login');
    // Some servers resend capabilities after login (RFC 5804 §2.1 allows it inside the OK); the
    // ones read before it are the ones that matter here.
    return session;
  } catch (err) {
    session.destroy();
    raw.destroy();
    throw err;
  }
}

// Runs fn with an open, signed-in session and always logs out.
export async function withSieve(target, auth, options, fn) {
  const session = await openSieve(target, auth, options);
  try {
    return await fn(session);
  } finally {
    await session.logout();
  }
}
