import { describe, it, expect } from 'vitest';
import { untrustedUidExpunge } from './providers.js';

describe('untrustedUidExpunge (#911)', () => {
  it.each(['imap.qq.com', 'IMAP.QQ.COM', 'imap.exmail.qq.com', 'imap.foxmail.com', 'imap.qq.com.'])('is true for %s', (host) => {
    expect(untrustedUidExpunge({ imap_host: host })).toBe(true);
  });

  it.each(['imap.gmail.com', 'notqq.com', 'imap.qq.com.example.org', 'qq.co', 'imap.163.com', ''])('is false for %s', (host) => {
    expect(untrustedUidExpunge({ imap_host: host })).toBe(false);
  });

  it('is false for an account without a host', () => {
    expect(untrustedUidExpunge({})).toBe(false);
    expect(untrustedUidExpunge(null)).toBe(false);
  });
});
