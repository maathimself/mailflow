import { createServer } from 'node:http';
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import WebSocket from 'ws';
vi.mock('./diagnosticsRing.js', () => ({ recordWsConnect: vi.fn(), recordWsDisconnect: vi.fn() }));

const APP = 'https://mail.example.com';

describe('isAllowedWsOrigin', () => {
  let isAllowedWsOrigin;
  beforeAll(async () => { ({ isAllowedWsOrigin } = await import('./websocket.js')); });
  const prod = { allowedOrigin: APP, production: true };

  it('accepts a client that sends no Origin (not a browser)', () => {
    expect(isAllowedWsOrigin(undefined, 'mail.example.com', prod)).toBe(true);
  });
  it("accepts APP_URL's origin", () => {
    expect(isAllowedWsOrigin(APP, 'backend:3000', prod)).toBe(true);
  });
  it('accepts a page on another address of the same server, opening its socket at that address', () => {
    expect(isAllowedWsOrigin('https://10.10.5.10', '10.10.5.10', prod)).toBe(true);
    expect(isAllowedWsOrigin('http://192.168.1.20:8080', '192.168.1.20:8080', prod)).toBe(true);
    expect(isAllowedWsOrigin('https://Mail.Other.net', 'mail.other.net', prod)).toBe(true);
  });
  it('refuses another site, whatever address the socket was sent to', () => {
    expect(isAllowedWsOrigin('https://evil.example', 'mail.example.com', prod)).toBe(false);
    expect(isAllowedWsOrigin('https://evil.example', '10.10.5.10', prod)).toBe(false);
    expect(isAllowedWsOrigin('https://mail.example.com.evil.example', 'mail.example.com', prod)).toBe(false);
  });
  it('refuses the same host on another port', () => {
    expect(isAllowedWsOrigin('https://10.10.5.10:8443', '10.10.5.10', prod)).toBe(false);
  });
  it('refuses an opaque or malformed origin, and one with no Host to compare', () => {
    expect(isAllowedWsOrigin('null', 'mail.example.com', prod)).toBe(false);
    expect(isAllowedWsOrigin('not a url', 'mail.example.com', prod)).toBe(false);
    expect(isAllowedWsOrigin('https://10.10.5.10', undefined, prod)).toBe(false);
  });
  it('without APP_URL in production, accepts only the same address', () => {
    const opts = { allowedOrigin: null, production: true };
    expect(isAllowedWsOrigin('https://10.10.5.10', '10.10.5.10', opts)).toBe(true);
    expect(isAllowedWsOrigin('https://evil.example', '10.10.5.10', opts)).toBe(false);
  });
  it('without APP_URL outside production, accepts any origin, as before', () => {
    expect(isAllowedWsOrigin('https://evil.example', 'localhost:3000', { allowedOrigin: null, production: false })).toBe(true);
  });
});

describe('the origin check on a real server, APP_URL set, in production', () => {
  let mod, server, wss, port;
  const saved = { APP_URL: process.env.APP_URL, NODE_ENV: process.env.NODE_ENV };
  beforeAll(async () => {
    process.env.APP_URL = APP;
    process.env.NODE_ENV = 'production';
    vi.resetModules();
    mod = await import('./websocket.js');
    server = createServer();
    wss = mod.createWebSocketServer(server);
    mod.setupWebSocket(wss, (req, _res, next) => { req.session = { userId: 'u1' }; next(); },
      { connectAllForUser: vi.fn().mockResolvedValue() });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
  });
  afterAll(async () => {
    await new Promise(resolve => wss.close(resolve));
    await new Promise(resolve => server.close(resolve));
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });
  afterEach(() => vi.restoreAllMocks());
  const open = origin => new Promise(resolve => {
    const client = new WebSocket(`ws://127.0.0.1:${port}/ws`, { origin });
    client.once('message', data => { resolve(JSON.parse(data).type); client.terminate(); });
    client.once('close', (code, reason) => resolve(`${code} ${reason}`));
  });

  it('connects a page loaded from the address the socket goes to, though it is not APP_URL', async () => {
    expect(await open(`http://127.0.0.1:${port}`)).toBe('connected');
  });
  it('refuses another site, and says why in the log once per origin', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await open('https://evil.example')).toBe('1008 Forbidden');
    expect(await open('https://evil.example')).toBe('1008 Forbidden');
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0][0]).toContain('WebSocket refused from https://evil.example');
    expect(warn.mock.calls[0][0]).toContain(`APP_URL (${APP})`);
    expect(warn.mock.calls[0][0]).toContain(`127.0.0.1:${port}`);
    expect(await open('https://other.example')).toBe('1008 Forbidden');
    expect(warn).toHaveBeenCalledTimes(2);
  });
});
