import { WebSocketServer } from 'ws';
import { recordWsConnect, recordWsDisconnect } from './diagnosticsRing.js';

// Derive the expected origin from APP_URL once at startup.
// If APP_URL is not set, origin validation is skipped outside production; log a warning so operators know.
const ALLOWED_ORIGIN = (() => {
  try { return process.env.APP_URL ? new URL(process.env.APP_URL).origin : null; } catch { return null; }
})();
if (!ALLOWED_ORIGIN) {
  if (process.env.NODE_ENV === 'production') {
    console.error('FATAL: APP_URL is not set in production. Only WebSocket connections from the address the page was loaded from will be accepted.');
  } else {
    console.warn('WARNING: APP_URL is not set — WebSocket origin validation is disabled. Set APP_URL in .env for production.');
  }
}

// Whether a WebSocket upgrade may proceed, judged by its Origin header. Browsers always send Origin
// on a WebSocket upgrade, and a page cannot set it or Host itself, so the check stops another site
// from opening a socket with the user's cookies (cross-site WebSocket hijacking). Accepted:
//  - no Origin: not a browser, so not a hijack (it still needs a session cookie);
//  - APP_URL's origin;
//  - an origin naming the very address the request was sent to (its Host header): the page and the
//    socket are same-origin. MailFlow reached at a second name or an IP (a LAN address beside the
//    public name) then keeps its live updates, where it used to be refused while everything else
//    worked. A site that points its own name at the server (DNS rebinding) passes this too, but
//    the browser sends it no MailFlow cookie, so the socket is closed as unauthorized.
// Without APP_URL, outside production, every origin is accepted, as before.
export function isAllowedWsOrigin(origin, host, { allowedOrigin = ALLOWED_ORIGIN, production = process.env.NODE_ENV === 'production' } = {}) {
  if (!origin) return true;
  if (allowedOrigin && origin === allowedOrigin) return true;
  if (host) {
    try {
      if (new URL(origin).host.toLowerCase() === String(host).toLowerCase()) return true;
    } catch { /* "null" or malformed: not same-origin */ }
  }
  return !allowedOrigin && !production;
}

// A refusal is logged, once per origin per 10 minutes: it closes the socket before the connect and
// disconnect lines, so the only trace used to be a tab that never got live updates.
const REFUSAL_LOG_MS = 10 * 60 * 1000;
const refusalsLogged = new Map();
function logRefusedOrigin(origin, host, now = Date.now()) {
  const key = String(origin).slice(0, 200);
  if (now - (refusalsLogged.get(key) ?? -Infinity) < REFUSAL_LOG_MS) return;
  if (refusalsLogged.size > 100) refusalsLogged.clear();
  refusalsLogged.set(key, now);
  console.warn(
    `WebSocket refused from ${key}: it matches neither APP_URL (${ALLOWED_ORIGIN ?? 'not set'}) nor the address it was sent to (${String(host ?? 'none').slice(0, 200)}). `
    + `If MailFlow is opened at ${key}, set APP_URL to it: until then that tab gets no live updates or notification sounds.`
  );
}

// Clients only ever send a small ping, in a single frame. ws otherwise buffers
// messages of up to 100 MiB for the handler to parse, and holds each fragment
// of an unfinished message as a view that keeps its whole socket read alive.
export function createWebSocketServer(server) {
  return new WebSocketServer({ server, maxPayload: 16 * 1024, maxFragments: 1 });
}

// Closes every client, with 1001 (going away) on shutdown or 1012 on a restart. The HTTP server's
// close() waits for every socket it accepted, upgraded ones too, so without this a shutdown always
// waited out its forced exit. A client that does not answer the close handshake within
// `terminateAfterMs` is cut off: ws would wait 30 s for it, longer than a shutdown has.
export function closeWebSocketClients(wss, code, reason, { terminateAfterMs = 2000 } = {}) {
  for (const ws of wss.clients) ws.close(code, reason);
  const timer = setTimeout(() => { for (const ws of wss.clients) ws.terminate(); }, terminateAfterMs);
  timer.unref?.();
}

export function setupWebSocket(wss, sessionMiddleware, imapManager) {
  wss.on('connection', (ws, req) => {
    // Transport errors can arrive during session lookup, before authentication.
    ws.on('error', err => {
      console.warn('WebSocket transport error:', err.message);
      ws.terminate();
    });
    // Reject cross-origin WebSocket connections (see isAllowedWsOrigin).
    const origin = req.headers.origin;
    if (!isAllowedWsOrigin(origin, req.headers.host)) {
      logRefusedOrigin(origin, req.headers.host);
      ws.close(1008, 'Forbidden');
      return;
    }

    // Parse session from upgrade request
    const fakeRes = {
      getHeader: () => {},
      setHeader: () => {},
      end: () => {}
    };

    sessionMiddleware(req, fakeRes, (err) => {
      if (ws.readyState !== 1) return;
      if (err) {
        // A temporary session-store outage should be retried, not treated as
        // invalid credentials (1008 disables automatic browser reconnects).
        ws.close(1011, 'Session unavailable');
        return;
      }
      const userId = req.session?.userId;
      if (!userId) {
        ws.close(1008, 'Unauthorized');
        return;
      }
      if (req.session.locked) {
        // Screen lock (#235) is server-enforced: don't stream live mail to a locked
        // session. POST /auth/lock closes the sockets already open; this blocks a new one.
        ws.close(1008, 'Locked');
        return;
      }
      ws.userId = userId;
      ws.sessionId = req.sessionID;
      recordWsConnect();
      ws._diagCounted = true;
      console.log(`WebSocket connected for user ${userId}`);
      ws.send(JSON.stringify({ type: 'connected' }));
      // Attached only after authentication, so a socket still waiting on the
      // session lookup, or already refused, never has its frames parsed.
      ws.on('message', async (data) => {
        try {
          const msg = JSON.parse(data);
          if (msg.type === 'ping') ws.send(JSON.stringify({ type: 'pong' }));
        } catch { /* ignore malformed client message */ }
      });
      // Re-establish IMAP connections if the server restarted (skips already-connected accounts)
      imapManager.connectAllForUser(userId).catch(err => {
        console.error('WebSocket account reconnect failed:', err.message);
      });
    });

    ws.on('close', () => {
      if (ws._diagCounted) recordWsDisconnect();
      console.log(`WebSocket disconnected`);
    });
  });
}
