import { describe, expect, it } from 'vitest';
import { mailerHeader } from './mailerIdentity.js';

// Outgoing mail carries no X-Mailer unless the admin asks for one (#877).
describe('mailerHeader', () => {
  it('is unset by default, so nodemailer sends no X-Mailer', () => {
    expect(mailerHeader({})).toBeUndefined();
    expect(mailerHeader({ SMTP_X_MAILER: '   ' })).toBeUndefined();
  });

  it('sends the configured value verbatim', () => {
    expect(mailerHeader({ SMTP_X_MAILER: ' Example Mailer 1.0 ' })).toBe('Example Mailer 1.0');
  });

  it('cannot start a second header', () => {
    expect(mailerHeader({ SMTP_X_MAILER: 'A\r\nBcc: x@example.com' })).toBe('A Bcc: x@example.com');
  });
});
