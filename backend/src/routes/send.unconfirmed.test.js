import { createServer } from 'net';
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';

// #939: a connection lost after the server took the message is not a failed send. It may have gone
// out, so the user is told to check Sent, and the same request can never deliver a second copy.
// The real send route and SMTP transport against a small SMTP server that misbehaves on purpose.
vi.mock('../services/db.js', () => ({ query: vi.fn() }));
vi.mock('../middleware/auth.js', () => ({ requireAuth: (req, _res, next) => { req.session = { userId: 'u1' }; next(); } }));
const store = vi.hoisted(() => new Map());
vi.mock('../services/kvStore.js', () => ({
  kv: {
    get: vi.fn(async key => store.get(key) ?? null),
    set: vi.fn(async (key, value, opts = {}) => {
      if (opts.NX && store.has(key)) return null;
      store.set(key, value);
      return 'OK';
    }),
    del: vi.fn(async key => (store.delete(key) ? 1 : 0)),
  },
}));
vi.mock('../index.js', () => ({ imapManager: {} }));
vi.mock('../utils/mailUtils.js', () => ({ resolveSentFolder: vi.fn(async () => null) }));
vi.mock('../services/smtpTransport.js', async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, createAccountSmtpTransport: vi.fn() };
});
vi.mock('./oauth.js', () => ({ refreshMicrosoftToken: vi.fn(), refreshGoogleToken: vi.fn() }));

import express from 'express';
import routes from './send.js';
import { query } from '../services/db.js';
import { createAccountSmtpTransport, createSmtpTransport } from '../services/smtpTransport.js';

const account = { id: 'a1', email_address: 'me@example.com', name: 'Me', oauth_provider: null };
let smtp, smtpPort, mode, delivered;
let app, base;

beforeAll(async () => {
  smtp = createServer(socket => {
    socket.on('error', () => {});
    let buffered = '';
    let inData = false;
    socket.write('220 smtp.example.com ESMTP\r\n');
    socket.on('data', chunk => {
      buffered += chunk.toString('latin1');
      let end;
      while ((end = buffered.indexOf('\r\n')) >= 0) {
        const line = buffered.slice(0, end);
        buffered = buffered.slice(end + 2);
        if (inData) {
          if (line === '.') {
            inData = false;
            delivered++;
            if (mode === 'afterData') return socket.destroy(); // took it all, never answered
            if (mode === 'reject552') { socket.write('552 5.3.4 Message too big\r\n'); continue; }
            socket.write('250 2.0.0 Queued\r\n');
          }
          continue;
        }
        const verb = line.split(/[ :]/)[0].toUpperCase();
        if (verb === 'EHLO') socket.write('250 smtp.example.com\r\n');
        else if (verb === 'MAIL') socket.write('250 2.1.0 OK\r\n');
        else if (verb === 'RCPT') socket.write('250 2.1.5 OK\r\n');
        else if (verb === 'DATA') {
          if (mode === 'beforeBody') return socket.destroy(); // never got the message
          inData = true;
          socket.write('354 Go ahead\r\n');
        } else if (verb === 'QUIT') socket.end('221 2.0.0 Bye\r\n');
        else socket.write('502 5.5.1 Unrecognized command\r\n');
      }
    });
  });
  await new Promise(resolve => smtp.listen(0, '127.0.0.1', resolve));
  smtpPort = smtp.address().port;

  app = express();
  app.use(express.json());
  app.use('/api/mail', routes);
  await new Promise(resolve => { app.server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${app.server.address().port}`;
});
afterAll(async () => {
  await new Promise(resolve => app.server.close(resolve));
  await new Promise(resolve => smtp.close(resolve));
});
beforeEach(() => {
  store.clear();
  delivered = 0;
  mode = 'ok';
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  query.mockImplementation(async sql => ({ rows: sql.includes('FROM email_accounts') ? [account] : [{ preferences: {}, id: 'book1' }] }));
  // The real transport, with whatever stage tracking the route asks for.
  createAccountSmtpTransport.mockImplementation(async (_acct, opts = {}) => ({
    account,
    transport: createSmtpTransport({ host: '127.0.0.1', addresses: ['127.0.0.1'] },
      { port: smtpPort, secure: false, ignoreTLS: true, connectionTimeout: 3000, greetingTimeout: 3000, socketTimeout: 3000 },
      undefined, { trackStage: opts.trackStage === true }),
  }));
});

const send = (key, extra = {}) => fetch(`${base}/api/mail/send`, {
  method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Idempotency-Key': key },
  body: JSON.stringify({ accountId: 'a1', to: ['you@example.com'], subject: 'Test', body: 'Hello', ...extra }),
});
const status = id => fetch(`${base}/api/mail/send/${id}`).then(r => r.json());

describe('a send whose answer was lost after the message went over (#939)', () => {
  it('is reported as unconfirmed, not failed', async () => {
    mode = 'afterData';
    const res = await send('k1');
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error: 'Could not confirm that your message was sent. Check your Sent folder before sending it again.',
      code: 'send_unconfirmed',
    });
    expect(delivered).toBe(1);
  });

  it('answers a retry of the same request the same way and sends nothing more', async () => {
    mode = 'afterData';
    await send('k2');
    mode = 'ok';
    const again = await send('k2');
    expect(again.status).toBe(500);
    expect((await again.json()).code).toBe('send_unconfirmed');
    expect(delivered).toBe(1);
    // Sending it again on purpose is a new request, with a new key.
    expect((await send('k2-new')).status).toBe(200);
    expect(delivered).toBe(2);
  });

  it('records a held send as unknown, so the composer asks the user to check Sent', async () => {
    mode = 'afterData';
    const res = await send('k3', { undoSeconds: 1 });
    expect(res.status).toBe(202);
    const { pendingId } = await res.json();
    await vi.waitFor(async () => {
      const s = await status(pendingId);
      expect(s).toEqual({ status: 'unknown', code: 'send_unconfirmed' });
    }, { timeout: 5000, interval: 100 });
    expect(delivered).toBe(1);
    // The lost-response retry of the request gets the same answer, never a second copy.
    const again = await send('k3', { undoSeconds: 1 });
    expect((await again.json()).code).toBe('send_unconfirmed');
    expect(delivered).toBe(1);
  });
});

describe('failures that certainly did not deliver keep their behavior', () => {
  it('a connection lost before the message body is a failure the same key can retry', async () => {
    mode = 'beforeBody';
    const res = await send('k4');
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.code).toBeUndefined();
    expect(body.error).not.toMatch(/confirm/);
    expect(delivered).toBe(0);
    mode = 'ok';
    expect((await send('k4')).status).toBe(200);
    expect(delivered).toBe(1);
  });

  it('a refusal after the data is a failure, not an unconfirmed send', async () => {
    mode = 'reject552';
    const res = await send('k5');
    expect(res.status).toBe(500);
    expect((await res.json()).code).toBe('smtp_too_large');
    expect(store.has('send_idem:u1:k5')).toBe(false);
  });

  it('a held send that certainly failed is still recorded as failed', async () => {
    mode = 'beforeBody';
    const res = await send('k6', { undoSeconds: 1 });
    const { pendingId } = await res.json();
    await vi.waitFor(async () => {
      expect((await status(pendingId)).status).toBe('failed');
    }, { timeout: 5000, interval: 100 });
  });

  it('a successful send is unchanged', async () => {
    const res = await send('k7');
    expect(res.status).toBe(200);
    expect((await res.json()).ok).toBe(true);
    expect(delivered).toBe(1);
  });
});
