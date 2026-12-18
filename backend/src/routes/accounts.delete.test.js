// Removing an account clears its plugin_data keys: those rows belong to the user, so the
// email_accounts cascade never reaches them (#342).
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../services/db.js', () => ({ query: vi.fn() }));
vi.mock('../middleware/auth.js', () => ({
  requireAuth: (req, _res, next) => { req.session = { userId: 'user-1' }; next(); },
}));
vi.mock('../index.js', () => ({ imapManager: { disconnectAccount: vi.fn().mockResolvedValue() } }));

import express from 'express';
import accountRoutes from './accounts.js';
import { query } from '../services/db.js';
import { pluginRegistry } from '../plugins/registry.js';
import { gtdPlugin } from '../plugins/gtd/index.js';

const ID = '66666666-6666-4666-8666-666666666666';
let server, base;
beforeAll(async () => {
  if (!pluginRegistry.has('gtd')) pluginRegistry.register(gtdPlugin);
  const app = express();
  app.use(express.json());
  app.use('/api/accounts', accountRoutes);
  await new Promise(resolve => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(async () => { await new Promise(resolve => server.close(resolve)); });

let failCleanup;
beforeEach(() => {
  failCleanup = false;
  query.mockReset().mockImplementation(async sql => {
    if (sql.includes('FROM email_accounts') && sql.trimStart().startsWith('SELECT')) return { rows: [{ id: ID }] };
    if (sql.startsWith('DELETE FROM plugin_data') && failCleanup) throw new Error('storage down');
    return { rows: [], rowCount: 0 };
  });
});

const remove = () => fetch(`${base}/api/accounts/${ID}`, { method: 'DELETE' });

describe('DELETE /api/accounts/:id', () => {
  it('deletes the account\'s GTD keys after the account row', async () => {
    const res = await remove();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    const sqls = query.mock.calls.map(([sql]) => sql);
    const accountDelete = sqls.findIndex(sql => sql.startsWith('DELETE FROM email_accounts'));
    const cleanup = sqls.findIndex(sql => sql.startsWith('DELETE FROM plugin_data'));
    expect(accountDelete).toBeGreaterThanOrEqual(0);
    expect(cleanup).toBeGreaterThan(accountDelete);
    expect(query.mock.calls[cleanup][1]).toEqual(['gtd', `delegation:${ID}:`]);
  });

  it('still answers ok and logs when the cleanup fails', async () => {
    failCleanup = true;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = await remove();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(warn).toHaveBeenCalledWith('Account delete hook failed (gtd):', 'storage down');
    warn.mockRestore();
  });
});
