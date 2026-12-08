// Screen-lock enforcement (#235). A locked session may only reach the endpoints
// needed to render the lock screen, unlock, or sign out; everything else returns
// 423 Locked until the PIN is verified (routes/auth.js sets req.session.locked).
// Matches the full path (minus query) so it can't fail open on mount-relative paths.
//
// The lock belongs to a browser session. An API token request has no `locked` flag, so it is
// never held here; its own allowlist (services/apiTokenAllowlist.js) decides what it reaches.
const LOCK_ALLOWED = new Set(['/api/auth/unlock', '/api/auth/logout', '/api/auth/me', '/api/health', '/api/version']);
// Write-only while locked: the composer open at lock time is handed to the server so the page
// keeps nothing to show (GHSA-9gm3-4jrr-28mw). Reading it back (GET) waits for the PIN.
const LOCK_ALLOWED_WRITES = new Set(['PUT /api/auth/compose-stash']);

export function screenLockGate(req, res, next) {
  const path = req.originalUrl.split('?')[0];
  if (req.session?.locked && !LOCK_ALLOWED.has(path) && !LOCK_ALLOWED_WRITES.has(`${req.method} ${path}`)) {
    return res.status(423).json({ error: 'Locked', locked: true });
  }
  next();
}
