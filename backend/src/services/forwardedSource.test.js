import { describe, it, expect } from 'vitest';
import { stripBlindCopyHeaders } from './forwardedSource.js';

const strip = (s) => stripBlindCopyHeaders(Buffer.from(s, 'latin1')).toString('latin1');

describe('stripBlindCopyHeaders (#943)', () => {
  it('returns the very same Buffer when there is no Bcc', () => {
    const src = Buffer.from('From: a@x\r\nTo: b@x\r\nSubject: hi\r\n\r\nBcc: not a header\r\n');
    expect(stripBlindCopyHeaders(src)).toBe(src);
  });

  it('drops Bcc and keeps every other byte', () => {
    expect(strip('From: a@x\r\nTo: b@x\r\nBcc: secret@x\r\nSubject: hi\r\n\r\nbody\r\n'))
      .toBe('From: a@x\r\nTo: b@x\r\nSubject: hi\r\n\r\nbody\r\n');
  });

  it('drops folded continuation lines with it, and only those', () => {
    expect(strip('From: a@x\r\nBcc: one@x,\r\n two@x,\r\n\tthree@x\r\nSubject: s\r\n  folded subject\r\n\r\nb'))
      .toBe('From: a@x\r\nSubject: s\r\n  folded subject\r\n\r\nb');
  });

  it('matches the name case-insensitively, with whitespace before the colon, and Resent-Bcc', () => {
    expect(strip('BCC: x@x\r\nbcc : y@x\r\nResent-Bcc: z@x\r\nRESENT-BCC:\r\nTo: b@x\r\n\r\nb'))
      .toBe('To: b@x\r\n\r\nb');
  });

  it('does not touch fields that only start or end like Bcc', () => {
    const src = 'X-Bcc: keep\r\nBcc-Note: keep\r\nResent-To: keep\r\n\r\nb';
    expect(strip(src)).toBe(src);
  });

  it('handles Bcc as the first and the last header', () => {
    expect(strip('Bcc: a@x\r\nTo: b@x\r\n\r\nb')).toBe('To: b@x\r\n\r\nb');
    expect(strip('To: b@x\r\nBcc: a@x\r\n\r\nb')).toBe('To: b@x\r\n\r\nb');
    expect(strip('To: b@x\r\nBcc: a@x\r\n  c@x\r\n\r\nb')).toBe('To: b@x\r\n\r\nb');
  });

  it('works with bare LF line endings', () => {
    expect(strip('To: b@x\nBcc: a@x\n c@x\nSubject: s\n\nBcc: body line\n'))
      .toBe('To: b@x\nSubject: s\n\nBcc: body line\n');
  });

  it('leaves the body, nested messages included, alone', () => {
    const body = '--b\r\nContent-Type: message/rfc822\r\n\r\nBcc: nested@x\r\nTo: n@x\r\n\r\nn\r\n--b--\r\n';
    expect(strip(`Bcc: outer@x\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n${body}`))
      .toBe(`Content-Type: multipart/mixed; boundary=b\r\n\r\n${body}`);
  });

  it('handles a header block with no body and no final line break', () => {
    expect(strip('To: b@x\r\nBcc: a@x')).toBe('To: b@x\r\n');
    expect(strip('Bcc: a@x\r\nTo: b@x')).toBe('To: b@x');
  });

  it('keeps 8-bit header bytes exactly', () => {
    const src = Buffer.concat([Buffer.from('Subject: '), Buffer.from([0xe9, 0xff, 0x80]), Buffer.from('\r\nBcc: a@x\r\n\r\nb')]);
    const out = stripBlindCopyHeaders(src);
    expect([...out]).toEqual([...Buffer.concat([Buffer.from('Subject: '), Buffer.from([0xe9, 0xff, 0x80]), Buffer.from('\r\n\r\nb')])]);
  });

  it('keeps malformed lines without a colon', () => {
    expect(strip('From someone\r\nBcc: a@x\r\nnot a field\r\n\r\nb')).toBe('From someone\r\nnot a field\r\n\r\nb');
  });

  it('leaves a source with no line feed at all as it is', () => {
    const src = Buffer.from('Bcc: a@x\rTo: b@x\r\rbody');
    expect(stripBlindCopyHeaders(src)).toBe(src);
  });

  it('passes non-Buffers and empty input through', () => {
    expect(stripBlindCopyHeaders(null)).toBe(null);
    const empty = Buffer.alloc(0);
    expect(stripBlindCopyHeaders(empty)).toBe(empty);
  });

  it('stays linear on hostile input', () => {
    const many = Buffer.from('Bcc: a\r\n'.repeat(200_000) + '\r\n' + 'x'.repeat(5_000_000));
    const longLine = Buffer.from('X' + 'a'.repeat(5_000_000) + '\r\n\r\nb');
    const folds = Buffer.from('Bcc: a\r\n' + ' b\r\n'.repeat(500_000) + 'To: c\r\n\r\nb');
    for (const src of [many, longLine, folds]) {
      const t = performance.now();
      stripBlindCopyHeaders(src);
      expect(performance.now() - t).toBeLessThan(1000);
    }
    expect(stripBlindCopyHeaders(folds).toString()).toBe('To: c\r\n\r\nb');
  });
});
