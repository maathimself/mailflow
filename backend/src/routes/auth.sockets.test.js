import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  closeSockets: vi.fn(),
  disconnectUser: vi.fn(),
  kv: { set: vi.fn() },
}));

vi.mock('../services/db.js', () => ({ query: mocks.query, pool: {}, withTransaction: fn => fn({ query: mocks.query }) }));
vi.mock('../index.js', () => ({
  imapManager: { closeSockets: mocks.closeSockets, disconnectUser: mocks.disconnectUser },
}));
vi.mock('../services/encryption.js', () => ({
  decrypt: value => value,
  encrypt: value => value,
}));
vi.mock('../services/pushNotifications.js', () => ({ pushConfigured: false }));
vi.mock('../services/hostValidation.js', () => ({
  validateHost: vi.fn(),
  resolveForConnection: vi.fn(),
}));
vi.mock('../services/connectionPolicy.js', () => ({
  getConnectionPolicy: vi.fn(),
}));
vi.mock('../services/authLimiter.js', () => ({
  authLimiterConfig: { maxRequests: 10, windowMs: 900000 },
}));
vi.mock('../services/authEvents.js', () => ({ logAuthEvent: vi.fn() }));
vi.mock('../services/mailer.js', () => ({ sendSystemEmail: vi.fn(), SystemEmailNotConfigured: class SystemEmailNotConfigured extends Error {} }));
vi.mock('./oidc.js', () => ({ buildEndSessionUrl: vi.fn(async () => null) }));
vi.mock('../services/categorizer.js', () => ({
  invalidateGlobalCategorizationCache: vi.fn(),
}));
vi.mock('../services/kvStore.js', () => ({ kv: mocks.kv }));
vi.mock('../services/rateLimiter.js', () => ({
  consume: vi.fn(async () => ({ limited: false })),
  reset: vi.fn(),
}));
// Password hashing is not under test, and bcrypt at cost 12 is slow enough to matter under load.
vi.mock('bcryptjs', () => ({
  default: { hash: vi.fn(async () => 'new-hash'), hashSync: () => 'dummy-hash', compare: vi.fn() },
}));

import express from 'express';
import authRoutes from './auth.js';

// What happened, in order, across the session store, the sessions table and the sockets.
let events;

function buildApp() {
  const app = express();
  app.use(express.json());
  // Stands in for express-session. Its store calls finish on a later tick, as the real
  // store's do, so a socket closed before the store has caught up shows in `events`.
  // destroy() drops req.session at once, as the real one does.
  app.use((req, _res, next) => {
    req.sessionID = 'sess-1';
    req.session = {
      userId: 'u1',
      destroy(cb) {
        delete req.session;
        setImmediate(() => { events.push('session destroyed'); cb(); });
      },
      save(cb) {
        const { locked } = this;
        setImmediate(() => { events.push(locked ? 'session saved locked' : 'session saved'); cb(); });
      },
    };
    next();
  });
  app.use('/api/auth', authRoutes);
  return app;
}

let server;
let base;

beforeAll(async () => {
  await new Promise((resolve) => { server = buildApp().listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  events = [];
  mocks.query.mockReset().mockResolvedValue({ rows: [] });
  mocks.closeSockets.mockReset().mockImplementation(() => { events.push('sockets closed'); });
  mocks.disconnectUser.mockReset().mockResolvedValue();
  mocks.kv.set.mockReset();
});

const post = (path, body = {}) => fetch(`${base}/api/auth${path}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

describe('ending a session closes the WebSockets it opened', () => {
  it('logout closes the sockets of this session once it is destroyed', async () => {
    const res = await post('/logout');
    expect(res.status).toBe(200);
    expect(mocks.closeSockets.mock.calls).toEqual([['u1', { sessionId: 'sess-1' }]]);
    expect(events).toEqual(['session destroyed', 'sockets closed']);
  });

  it('lock closes the sockets of this session once the lock is saved, so a reconnect is refused', async () => {
    const res = await post('/lock');
    expect(res.status).toBe(200);
    expect(mocks.closeSockets.mock.calls).toEqual([['u1', { sessionId: 'sess-1', reason: 'Locked' }]]);
    expect(events).toEqual(['session saved locked', 'sockets closed']);
  });

  it('a password reset closes every socket of the user once their sessions are deleted', async () => {
    mocks.query.mockImplementation(async (sql, params) => {
      if (sql.includes('DELETE FROM sessions')) events.push(`deleted sessions of ${params[0]}`);
      return /DELETE FROM password_reset_tokens|^SELECT 1 FROM users/.test(sql) ? { rows: [{ user_id: 'u1' }] } : { rows: [] };
    });

    const res = await post('/reset-password', { token: 'reset-token', password: 'a-new-password' });
    expect(res.status).toBe(200);
    expect(mocks.closeSockets.mock.calls).toEqual([['u1']]);
    expect(events).toEqual(['deleted sessions of u1', 'sockets closed']);
  });
});
