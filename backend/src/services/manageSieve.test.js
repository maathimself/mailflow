import { afterEach, describe, expect, it } from 'vitest';
import net from 'node:net';
import tls from 'node:tls';
import {
  parseResponse, ResponseReader, parseCapabilities, encodeString, scriptNameError, openSieve, withSieve, SieveError,
  MAX_SCRIPT_BYTES,
} from './manageSieve.js';

const b = (s) => Buffer.from(s, 'utf8');

describe('parseResponse', () => {
  it('reads data lines, then the final OK with its code and message', () => {
    const r = parseResponse(b('"main" ACTIVE\r\n"other"\r\nOK (WARNINGS) "line 2: deprecated"\r\nrest'));
    expect(r.lines).toEqual([['main', { atom: 'ACTIVE' }], ['other']]);
    expect(r.status).toBe('OK');
    expect(r.code).toEqual({ name: 'WARNINGS', args: [] });
    expect(r.message).toBe('line 2: deprecated');
  });

  it('unescapes quoted strings and reads literals by byte count, UTF-8 included', () => {
    const script = 'if header :is "x" "ü✓" {\r\n  keep;\r\n}\r\n';
    const r = parseResponse(b(`"a \\"q\\" \\\\ b"\r\n{${Buffer.byteLength(script)}}\r\n${script}\r\nOK\r\n`));
    expect(r.lines[0]).toEqual(['a "q" \\ b']);
    expect(r.lines[1]).toEqual([script]);
  });

  it('waits for more data instead of guessing, at every cut point', () => {
    const full = b('"s1" ACTIVE\r\n{5}\r\nab\r\nc\r\nNO (NONEXISTENT) "Script not found"\r\n');
    for (let i = 0; i < full.length; i++) expect(parseResponse(full.subarray(0, i))).toBeNull();
    const r = parseResponse(full);
    expect(r.status).toBe('NO');
    expect(r.code.name).toBe('NONEXISTENT');
    expect(r.lines[1]).toEqual(['ab\r\nc']);
  });

  it('reads a response code with arguments and BYE', () => {
    expect(parseResponse(b('NO (QUOTA/MAXSIZE) "Too big"\r\n')).code).toEqual({ name: 'QUOTA/MAXSIZE', args: [] });
    expect(parseResponse(b('BYE (REFERRAL "sieve://other") "Go away"\r\n'))).toMatchObject({ status: 'BYE', code: { name: 'REFERRAL', args: ['sieve://other'] }, message: 'Go away' });
  });

  it('refuses a literal larger than a script can be, and malformed input', () => {
    expect(() => parseResponse(b(`{${MAX_SCRIPT_BYTES + 1}}\r\n`))).toThrow(SieveError);
    expect(() => parseResponse(b('{12x}\r\n'))).toThrow(/Malformed literal/);
    expect(() => parseResponse(b('"abc\r\n'))).toThrow(/Line break inside a quoted string/);
    expect(() => parseResponse(b('OK ((\r\n'))).toThrow(/Unbalanced/);
    expect(() => parseResponse(b(`"${'x'.repeat(70 * 1024)}"\r\n`))).toThrow(/too long/);
  });

  it('does not count a large literal towards the line length cap', () => {
    const big = 'x'.repeat(200 * 1024);
    expect(parseResponse(b(`{${big.length}}\r\n${big} "more"\r\nOK\r\n`)).lines[0]).toEqual([big, 'more']);
  });
});

describe('ResponseReader', () => {
  const drip = (reader, text) => { for (const byte of b(text)) reader.push(Buffer.from([byte])); };

  it('gives the same responses one byte at a time, and keeps what follows for the next one', () => {
    const reader = new ResponseReader();
    drip(reader, '"main" ACTIVE\r\n{4}\r\nab\r\n\r\nOK "done"\r\n"next"\r\n');
    expect(reader.ready).toEqual([{ lines: [['main', { atom: 'ACTIVE' }], ['ab\r\n']], status: 'OK', code: null, message: 'done' }]);
    drip(reader, 'NO "nope"\r\n');
    expect(reader.ready[1]).toMatchObject({ lines: [['next']], status: 'NO', message: 'nope' });
  });

  // A hostile server that drips bytes must cost linear work: before this reader, every packet
  // re-parsed the whole response so far, which blocked the event loop for seconds.
  it('stays fast when a server drips a large response a byte at a time', () => {
    const started = performance.now();
    const lines = new ResponseReader();
    for (let i = 0; i < 9000; i++) drip(lines, '"s"\r\n');
    const literal = new ResponseReader();
    drip(literal, `{${600 * 1024}}\r\n`);
    for (let i = 0; i < 600 * 1024; i++) literal.push(Buffer.from([i % 64 === 0 ? 0x0a : 0x61]));
    const noBreak = new ResponseReader();
    for (let i = 0; i < 60 * 1024; i++) noBreak.push(Buffer.from([0x61]));
    expect(performance.now() - started).toBeLessThan(3000);
    expect(lines.lines.length).toBe(9000);
    expect(literal.ready).toEqual([]);
  });

  it('caps a response in bytes and in lines', () => {
    const big = new ResponseReader();
    expect(() => { for (let i = 0; i < 20; i++) big.push(Buffer.alloc(64 * 1024, 0x61)); }).toThrow(/more data than expected/);
    const many = new ResponseReader();
    expect(() => many.push(b('"s"\r\n'.repeat(10_001)))).toThrow(/more lines than expected/);
  });

  it('refuses a flood of responses nobody asked for', () => {
    expect(() => new ResponseReader().push(b('OK\r\n'.repeat(5)))).toThrow(/nobody asked for/);
  });
});

describe('parseCapabilities', () => {
  it('collects the capabilities that matter', () => {
    const r = parseResponse(b('"IMPLEMENTATION" "Dovecot Pigeonhole"\r\n"SIEVE" "fileinto vacation"\r\n"SASL" "PLAIN login"\r\n"STARTTLS"\r\n"VERSION" "1.0"\r\n"MAXREDIRECTS" "4"\r\nOK\r\n'));
    expect(parseCapabilities(r.lines)).toEqual({
      implementation: 'Dovecot Pigeonhole', sieve: ['fileinto', 'vacation'], sasl: ['PLAIN', 'LOGIN'],
      starttls: true, version: '1.0', maxRedirects: 4,
    });
  });
});

describe('encodeString', () => {
  it('quotes plain short strings and sends anything else as a non-synchronizing literal', () => {
    expect(encodeString('main')).toBe('"main"');
    expect(encodeString('ü✓')).toBe('"ü✓"');
    expect(encodeString('a"b')).toBe('{3+}\r\na"b');
    expect(encodeString('a\r\nb')).toBe('{4+}\r\na\r\nb');
    expect(encodeString('✓\n')).toBe('{4+}\r\n✓\n');
    expect(encodeString('x'.repeat(2000)).startsWith('{2000+}\r\n')).toBe(true);
  });
});

describe('scriptNameError', () => {
  it('accepts ordinary names and refuses empty, long, control-character and padded ones', () => {
    for (const ok of ['main', 'My filters ✓', 'a/b', 'x'.repeat(128)]) expect(scriptNameError(ok)).toBeNull();
    for (const bad of ['', null, 42, 'x'.repeat(129), 'a\nb', 'a\u0000', 'a b', ' main', 'main ']) expect(scriptNameError(bad)).toBeTruthy();
  });
});

// A scripted ManageSieve server: `script` answers each received command line (string or function).
const servers = [];
afterEach(async () => { await Promise.all(servers.splice(0).map(s => new Promise(r => s.close(r)))); });
function fakeServer({ greeting, onLine, silent = false }) {
  const received = [];
  const server = net.createServer((sock) => {
    if (!silent) sock.write(greeting);
    let buf = Buffer.alloc(0);
    // Reassembles a command from its lines and {n+} literals (each shown JSON-quoted), then answers it.
    const take = () => {
      let line = '';
      let pos = 0;
      for (;;) {
        const i = buf.indexOf('\r\n', pos);
        if (i === -1) return false;
        const part = buf.subarray(pos, i).toString('utf8');
        const lit = /\{(\d+)\+\}$/.exec(part);
        if (!lit) { line += part; pos = i + 2; break; }
        const n = Number(lit[1]);
        if (buf.length < i + 2 + n) return false;
        line += part.slice(0, lit.index) + JSON.stringify(buf.subarray(i + 2, i + 2 + n).toString('utf8'));
        pos = i + 2 + n;
      }
      buf = buf.subarray(pos);
      received.push(line);
      return line;
    };
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      let line;
      while ((line = take()) !== false) {
        const out = onLine(line, sock);
        if (out) sock.write(out);
      }
    });
    sock.on('error', () => {});
  });
  servers.push(server);
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, received })));
}
const PLAIN_GREETING = '"IMPLEMENTATION" "Fake"\r\n"SASL" "PLAIN"\r\n"SIEVE" "fileinto"\r\n"VERSION" "1.0"\r\nOK "ready"\r\n';

describe('openSieve', () => {
  it('refuses a server without STARTTLS unless plain text is allowed, before sending the password', async () => {
    const srv = await fakeServer({ greeting: PLAIN_GREETING, onLine: () => 'OK\r\n' });
    await expect(openSieve({ host: '127.0.0.1', port: srv.port }, { user: 'u', pass: 'p' })).rejects.toMatchObject({ code: 'no_tls' });
    expect(srv.received.some(l => l.startsWith('AUTHENTICATE'))).toBe(false);
  });

  it('signs in with SASL PLAIN when plain text is allowed, and runs the commands', async () => {
    const srv = await fakeServer({
      greeting: PLAIN_GREETING,
      onLine: (line) => {
        if (line.startsWith('AUTHENTICATE')) return 'OK "Logged in"\r\n';
        if (line === 'LISTSCRIPTS') return '"one" ACTIVE\r\n"two"\r\nOK\r\n';
        if (line.startsWith('GETSCRIPT')) return '{6}\r\nkeep;\n\r\nOK\r\n';
        if (line.startsWith('PUTSCRIPT "bad"')) return 'NO "line 1: error"\r\n';
        if (line === 'LOGOUT') return 'OK "bye"\r\n';
        return 'OK\r\n';
      },
    });
    const out = await withSieve({ host: '127.0.0.1', port: srv.port }, { user: 'ann', pass: 'pw ✓' }, { allowPlaintext: true }, async (s) => ({
      list: await s.listScripts(),
      text: await s.getScript('one'),
      bad: await s.putScript('bad', 'x'),
      good: await s.putScript('a"b', 'keep;\r\n'),
    }));
    expect(out.list).toEqual([{ name: 'one', active: true }, { name: 'two', active: false }]);
    expect(out.text).toBe('keep;\n');
    expect(out.bad).toMatchObject({ ok: false, message: 'line 1: error' });
    expect(out.good.ok).toBe(true);
    const auth = srv.received.find(l => l.startsWith('AUTHENTICATE'));
    expect(Buffer.from(auth.split('"')[3], 'base64').toString('utf8')).toBe('\0ann\0pw ✓');
    expect(srv.received).toContain('PUTSCRIPT "a\\"b" "keep;\\r\\n"');
    expect(srv.received.at(-1)).toBe('LOGOUT');
  });

  it('reports a refused login and a server without PLAIN', async () => {
    const srv = await fakeServer({ greeting: PLAIN_GREETING, onLine: (l) => (l.startsWith('AUTHENTICATE') ? 'NO "Authentication failed."\r\n' : 'OK\r\n') });
    await expect(openSieve({ host: '127.0.0.1', port: srv.port }, { user: 'u', pass: 'p' }, { allowPlaintext: true })).rejects.toMatchObject({ code: 'auth', message: 'Authentication failed.' });
    const noPlain = await fakeServer({ greeting: '"SASL" "GSSAPI"\r\nOK\r\n', onLine: () => 'OK\r\n' });
    await expect(openSieve({ host: '127.0.0.1', port: noPlain.port }, { user: 'u', pass: 'p' }, { allowPlaintext: true })).rejects.toMatchObject({ code: 'no_plain' });
  });

  it('turns a NO into an error with the response code, and BYE into a connection error', async () => {
    const srv = await fakeServer({
      greeting: PLAIN_GREETING,
      onLine: (line) => {
        if (line.startsWith('AUTHENTICATE')) return 'OK\r\n';
        if (line.startsWith('DELETESCRIPT')) return 'NO (ACTIVE) "Cannot delete the active script"\r\n';
        if (line.startsWith('GETSCRIPT')) return 'BYE "Shutting down"\r\n';
        return 'OK\r\n';
      },
    });
    const s = await openSieve({ host: '127.0.0.1', port: srv.port }, { user: 'u', pass: 'p' }, { allowPlaintext: true });
    await expect(s.deleteScript('main')).rejects.toMatchObject({ code: 'no', responseCode: 'ACTIVE' });
    await expect(s.getScript('main')).rejects.toMatchObject({ code: 'connect', message: 'Shutting down' });
    s.destroy();
  });

  it('gives up on a server that never greets, and on a closed port', async () => {
    const silent = await fakeServer({ greeting: '', silent: true, onLine: () => null });
    const t0 = Date.now();
    await expect(openSieve({ host: '127.0.0.1', port: silent.port }, { user: 'u', pass: 'p' }, { connectTimeoutMs: 300 })).rejects.toMatchObject({ code: 'timeout' });
    expect(Date.now() - t0).toBeLessThan(2000);
    const probe = net.createServer();
    await new Promise(r => probe.listen(0, '127.0.0.1', r));
    const closedPort = probe.address().port;
    await new Promise(r => probe.close(r));
    await expect(openSieve({ host: '127.0.0.1', port: closedPort }, { user: 'u', pass: 'p' })).rejects.toMatchObject({ code: 'connect' });
  });

  it('drops a server that sends more than a response can hold', async () => {
    const srv = await fakeServer({
      greeting: PLAIN_GREETING,
      onLine: (line, sock) => {
        if (line.startsWith('AUTHENTICATE')) return 'OK\r\n';
        if (line === 'LISTSCRIPTS') { const chunk = `"${'x'.repeat(60000)}"\r\n`; for (let i = 0; i < 40; i++) sock.write(chunk); }
        return null;
      },
    });
    const s = await openSieve({ host: '127.0.0.1', port: srv.port }, { user: 'u', pass: 'p' }, { allowPlaintext: true });
    await expect(s.listScripts()).rejects.toMatchObject({ code: 'too_large' });
    s.destroy();
  });

  it('renames by copy on a server without RENAMESCRIPT, keeping the script active', async () => {
    const store = new Map([['old', 'keep;']]);
    let active = 'old';
    const srv = await fakeServer({
      greeting: '"SASL" "PLAIN"\r\nOK\r\n',
      onLine: (line) => {
        if (line.startsWith('AUTHENTICATE')) return 'OK\r\n';
        if (line === 'LISTSCRIPTS') return [...store.keys()].map(n => `"${n}"${n === active ? ' ACTIVE' : ''}\r\n`).join('') + 'OK\r\n';
        let m;
        if ((m = /^GETSCRIPT "(.*)"$/.exec(line))) return `{${store.get(m[1]).length}}\r\n${store.get(m[1])}\r\nOK\r\n`;
        if ((m = /^PUTSCRIPT "(.*?)" "(.*)"$/.exec(line))) { store.set(m[1], m[2]); return 'OK\r\n'; }
        if ((m = /^SETACTIVE "(.*)"$/.exec(line))) { active = m[1]; return 'OK\r\n'; }
        if ((m = /^DELETESCRIPT "(.*)"$/.exec(line))) { store.delete(m[1]); return 'OK\r\n'; }
        if (line.startsWith('RENAMESCRIPT')) return 'NO "unknown command"\r\n';
        return 'OK\r\n';
      },
    });
    await withSieve({ host: '127.0.0.1', port: srv.port }, { user: 'u', pass: 'p' }, { allowPlaintext: true }, s => s.renameScript('old', 'new'));
    expect([...store.keys()]).toEqual(['new']);
    expect(active).toBe('new');
    expect(srv.received.some(l => l.startsWith('RENAMESCRIPT'))).toBe(false);
  });

  it('puts things back when a copy-rename fails part way', async () => {
    const store = new Map([['old', 'keep;']]);
    let active = 'old';
    const srv = await fakeServer({
      greeting: '"SASL" "PLAIN"\r\nOK\r\n',
      onLine: (line) => {
        if (line.startsWith('AUTHENTICATE')) return 'OK\r\n';
        if (line === 'LISTSCRIPTS') return [...store.keys()].map(n => `"${n}"${n === active ? ' ACTIVE' : ''}\r\n`).join('') + 'OK\r\n';
        let m;
        if ((m = /^GETSCRIPT "(.*)"$/.exec(line))) return `{${store.get(m[1]).length}}\r\n${store.get(m[1])}\r\nOK\r\n`;
        if ((m = /^PUTSCRIPT "(.*?)" "(.*)"$/.exec(line))) { store.set(m[1], m[2]); return 'OK\r\n'; }
        if ((m = /^SETACTIVE "(.*)"$/.exec(line))) { active = m[1]; return 'OK\r\n'; }
        if ((m = /^DELETESCRIPT "(.*)"$/.exec(line))) {
          if (m[1] === 'old') return 'NO "Permission denied"\r\n';
          store.delete(m[1]); return 'OK\r\n';
        }
        return 'OK\r\n';
      },
    });
    await expect(withSieve({ host: '127.0.0.1', port: srv.port }, { user: 'u', pass: 'p' }, { allowPlaintext: true }, s => s.renameScript('old', 'new')))
      .rejects.toMatchObject({ code: 'no', message: 'Permission denied' });
    expect([...store.keys()]).toEqual(['old']);
    expect(active).toBe('old');
  });
});

// A self-signed certificate for localhost / 127.0.0.1 (valid until 2126), for STARTTLS tests only.
const TEST_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgJA8K6PQ0rp1ytkCp
qNU4hQfZWmnkRC0UM2KzkSidQu6hRANCAASq2OqfIHpwRQEgIzcQ3IAYIiRTLCIc
c0kcjtCLsL3/hMS2uNIdzso/hg7Xis0Xyp9+i0vvMCqJwN6ylHnwcdFq
-----END PRIVATE KEY-----`;
const TEST_CERT = `-----BEGIN CERTIFICATE-----
MIIBmzCCAUGgAwIBAgIUQnZ0iSw1T/wv5mMRRBsFq47j0twwCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJbG9jYWxob3N0MCAXDTI2MTIxNTIxMjcyNVoYDzIxMjYxMTIx
MjEyNzI1WjAUMRIwEAYDVQQDDAlsb2NhbGhvc3QwWTATBgcqhkjOPQIBBggqhkjO
PQMBBwNCAASq2OqfIHpwRQEgIzcQ3IAYIiRTLCIcc0kcjtCLsL3/hMS2uNIdzso/
hg7Xis0Xyp9+i0vvMCqJwN6ylHnwcdFqo28wbTAdBgNVHQ4EFgQUIxBCng2C++OJ
3Bv5IbGVqDw3SqUwHwYDVR0jBBgwFoAUIxBCng2C++OJ3Bv5IbGVqDw3SqUwDwYD
VR0TAQH/BAUwAwEB/zAaBgNVHREEEzARgglsb2NhbGhvc3SHBH8AAAEwCgYIKoZI
zj0EAwIDSAAwRQIhAJkMMSVv+oMCraFqyDHU8jfNVjwJS/s8UmPJ2OI0JFHYAiBJ
uDuYLshwPjgln3UzvlKKV/XC2ykRAO1EZsRS5JAalA==
-----END CERTIFICATE-----`;

// A STARTTLS server. mode 'rfc' sends its capabilities again after the handshake, as RFC 5804
// requires; mode 'james' (Apache James, as at Purelymail) sends them in plain text right after
// its STARTTLS OK and never again, and answers CAPABILITY. plainExtra is what it sends in plain
// text after the OK.
function tlsServer({ mode, plainExtra = '', tlsCaps }) {
  const received = [];
  const caps = '"IMPLEMENTATION" "Test"\r\n"SASL" "PLAIN"\r\n"VERSION" "1.0"\r\n';
  const capsAfter = tlsCaps ?? caps;
  const lines = (sock, onLine) => {
    let buf = '';
    sock.on('data', d => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\r\n')) !== -1) { const line = buf.slice(0, i); buf = buf.slice(i + 2); received.push(line); onLine(line); }
    });
  };
  const server = net.createServer((sock) => {
    sock.on('error', () => {});
    sock.write(caps + '"STARTTLS"\r\nOK\r\n');
    let upgraded = false;
    lines(sock, (line) => {
      if (upgraded || line !== 'STARTTLS') return;
      upgraded = true;
      sock.removeAllListeners('data');
      sock.write('OK\r\n' + plainExtra);
      const secure = new tls.TLSSocket(sock, { isServer: true, key: TEST_KEY, cert: TEST_CERT });
      secure.on('error', () => {});
      secure.on('secure', () => { if (mode === 'rfc') secure.write(capsAfter + 'OK\r\n'); });
      lines(secure, (cmd) => {
        let m;
        if (cmd === 'CAPABILITY') secure.write(capsAfter + 'OK\r\n');
        else if ((m = /^NOOP "(.*)"$/.exec(cmd))) secure.write(`OK (TAG "${m[1]}") "Done"\r\n`);
        else if (cmd.startsWith('AUTHENTICATE')) secure.write('OK\r\n');
        else if (cmd === 'LISTSCRIPTS') secure.write('"main" ACTIVE\r\nOK\r\n');
        else secure.write('OK\r\n');
      });
    });
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => { servers.push(server); r({ port: server.address().port, received }); }));
}

describe('STARTTLS', () => {
  const open = (port) => openSieve({ host: '127.0.0.1', servername: 'localhost', port }, { user: 'u', pass: 'p' }, { rejectUnauthorized: false });

  it('works with a server that resends its capabilities after TLS (RFC 5804)', async () => {
    const srv = await tlsServer({ mode: 'rfc' });
    const s = await open(srv.port);
    expect(s.capabilities.implementation).toBe('Test');
    expect(await s.listScripts()).toEqual([{ name: 'main', active: true }]);
    s.destroy();
  });

  it('works with a server that sends them in plain text before the handshake and never again', async () => {
    const srv = await tlsServer({ mode: 'james', plainExtra: '"IMPLEMENTATION" "Test"\r\n"SASL" "PLAIN"\r\nOK\r\n' });
    const s = await open(srv.port);
    expect(s.capabilities.implementation).toBe('Test');
    expect(await s.listScripts()).toEqual([{ name: 'main', active: true }]);
    expect(srv.received).toContain('CAPABILITY');
    s.destroy();
  });

  it('ignores anything sent in plain text after the STARTTLS OK', async () => {
    const srv = await tlsServer({
      mode: 'rfc',
      plainExtra: '"IMPLEMENTATION" "Injected"\r\n"SASL" "PLAIN"\r\nOK\r\n',
      tlsCaps: '"IMPLEMENTATION" "Real"\r\n"SASL" "PLAIN"\r\n"VERSION" "1.0"\r\n',
    });
    const s = await open(srv.port);
    expect(s.capabilities.implementation).toBe('Real');
    s.destroy();
  });

  it('checks the certificate by default', async () => {
    const srv = await tlsServer({ mode: 'rfc' });
    await expect(openSieve({ host: '127.0.0.1', servername: 'localhost', port: srv.port }, { user: 'u', pass: 'p' })).rejects.toMatchObject({ code: 'tls' });
  });
});
