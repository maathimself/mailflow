import { describe, it, expect } from 'vitest';
import { bimiProvenance, provenanceHolds } from './senderBimi.js';
const account = { trusted_authserv_id: 'MX.EXAMPLE' };
const parsed = { fromEmail: 'news@brand.example', parsedHeaders: { 'authentication-results': 'mx.example; dmarc=pass header.from=brand.example' } };
describe('BIMI proof', () => {
  it('requires trusted, aligned header proof', () => {
    expect(bimiProvenance(account, parsed)).toEqual(['brand.example', 'mx.example']);
    expect(bimiProvenance({}, parsed)).toEqual([null, null]);
    expect(bimiProvenance(account, { ...parsed, fromEmail: 'a@other.example' })).toEqual([null, null]);
  });
  it('checks current provenance', () => {
    expect(provenanceHolds({ bimi_authserv_id: 'mx.example', trusted_authserv_id: 'MX.EXAMPLE' })).toBe(true);
    expect(provenanceHolds({ bimi_authserv_id: 'mx.example', trusted_authserv_id: '' })).toBe(false);
    expect(provenanceHolds({ bimi_authserv_id: '', trusted_authserv_id: 'mx.example' })).toBe(false);
    expect(provenanceHolds({ bimi_authserv_id: 'mx.example', trusted_authserv_id: 'other' })).toBe(false);
  });
});
