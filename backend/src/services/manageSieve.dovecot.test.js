import { describe, expect, it } from 'vitest';
import { openSieve, withSieve } from './manageSieve.js';

// Against a real Dovecot Pigeonhole ManageSieve server (#374). Skipped unless pointed at one:
//   docker run -d --name sieve-test -p 127.0.0.1:14190:4190 dovecot/dovecot:2.3.21
//   MAILFLOW_TEST_SIEVE=127.0.0.1:14190 npx vitest run src/services/manageSieve.dovecot.test.js
// That image accepts any user with the password "pass" and serves a self-signed certificate.
const spec = process.env.MAILFLOW_TEST_SIEVE;
const [host, port] = (spec || ':').split(':');
const target = { host, port: Number(port), servername: null };
const options = { rejectUnauthorized: false };
const user = () => ({ user: `t${Date.now()}${Math.floor(Math.random() * 1e6)}`, pass: 'pass' });

describe.skipIf(!spec)('ManageSieve against Dovecot', () => {
  it('signs in after STARTTLS and reads the capabilities sent after TLS', async () => {
    const s = await openSieve(target, user(), options);
    expect(s.capabilities.sasl).toContain('PLAIN');
    expect(s.capabilities.sieve).toContain('fileinto');
    expect(s.capabilities.version).toBe('1.0');
    await s.logout();
  });

  it('round-trips scripts exactly, checks, activates, renames and deletes', async () => {
    await withSieve(target, user(), options, async (s) => {
      expect(await s.listScripts()).toEqual([]);
      const script = 'require ["fileinto"];\r\nif header :contains "subject" "invoice \\"x\\"" { fileinto "Invoices"; }\r\n# ü ✓\r\n';
      expect((await s.checkScript(script)).ok).toBe(true);
      const bad = await s.checkScript('if foo { keep; }');
      expect(bad.ok).toBe(false);
      expect(bad.message).toMatch(/unknown test 'foo'/);
      expect((await s.putScript('main "q" ✓', script)).ok).toBe(true);
      expect((await s.putScript('broken', 'fileinto "x";')).ok).toBe(false);
      await s.setActive('main "q" ✓');
      expect(await s.listScripts()).toEqual([{ name: 'main "q" ✓', active: true }]);
      expect(await s.getScript('main "q" ✓')).toBe(script);
      await s.renameScript('main "q" ✓', 'Renamed');
      expect(await s.listScripts()).toEqual([{ name: 'Renamed', active: true }]);
      await expect(s.deleteScript('Renamed')).rejects.toMatchObject({ code: 'no', responseCode: 'ACTIVE' });
      await expect(s.getScript('missing')).rejects.toMatchObject({ code: 'no', responseCode: 'NONEXISTENT' });
      await s.setActive('');
      await s.deleteScript('Renamed');
      const big = `# ${'x'.repeat(300_000)}\r\nkeep;\r\n`;
      expect((await s.putScript('big', big)).ok).toBe(true);
      expect(await s.getScript('big')).toBe(big);
      await s.deleteScript('big');
      expect(await s.listScripts()).toEqual([]);
    });
  });

  it('refuses a wrong password and an untrusted certificate', async () => {
    await expect(openSieve(target, { user: 'x', pass: 'wrong' }, options)).rejects.toMatchObject({ code: 'auth' });
    await expect(openSieve(target, user(), { rejectUnauthorized: true })).rejects.toMatchObject({ code: 'tls' });
  });
});
