// Node's fetch reports every connection failure as "fetch failed" and keeps the reason in
// err.cause. The CardDAV error must carry that reason (#917): "Could not reach the CardDAV
// server: fetch failed" told the user nothing about a refused connection, a DNS failure, a
// certificate problem or MailFlow's own private-address guard.
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('./hostValidation.js', () => ({ validateHost: vi.fn(async () => null) }));
vi.mock('./safeFetch.js', () => ({ safeFetch: vi.fn() }));

import { discoverAddressBooks } from './carddavClient.js';
import { safeFetch } from './safeFetch.js';

const fetchFailed = cause => Object.assign(new TypeError('fetch failed'), { cause });
const discover = () => discoverAddressBooks({ serverUrl: 'https://dav.example.com/', username: 'u', password: 'p' });

describe('CardDAV connection failures name their cause', () => {
  beforeEach(() => { safeFetch.mockReset(); });

  it("shows the private-address guard's reason", async () => {
    safeFetch.mockRejectedValue(fetchFailed(Object.assign(new Error('Host resolves to a private or reserved IP address'), { code: 'ERR_BLOCKED_PRIVATE_IP' })));
    await expect(discover()).rejects.toThrow('Could not reach the CardDAV server: Host resolves to a private or reserved IP address (ERR_BLOCKED_PRIVATE_IP)');
  });

  it('shows a refused connection without repeating its code', async () => {
    safeFetch.mockRejectedValue(fetchFailed(Object.assign(new Error('connect ECONNREFUSED 203.0.113.7:443'), { code: 'ECONNREFUSED' })));
    await expect(discover()).rejects.toThrow(/^Could not reach the CardDAV server: connect ECONNREFUSED 203\.0\.113\.7:443$/);
  });

  it('shows a certificate failure with its code', async () => {
    safeFetch.mockRejectedValue(fetchFailed(Object.assign(new Error('unable to verify the first certificate'), { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' })));
    await expect(discover()).rejects.toThrow('unable to verify the first certificate (UNABLE_TO_VERIFY_LEAF_SIGNATURE)');
  });

  it('falls back to the error itself when there is no cause', async () => {
    safeFetch.mockRejectedValue(new TypeError('fetch failed'));
    await expect(discover()).rejects.toThrow(/^Could not reach the CardDAV server: fetch failed$/);
  });

  it('still reports a timeout as a timeout', async () => {
    safeFetch.mockRejectedValue(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }));
    await expect(discover()).rejects.toThrow('CardDAV server did not respond (timed out)');
  });
});
