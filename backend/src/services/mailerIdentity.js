// Outgoing mail names no software by default (#877). Which client sent a message is the
// sender's business, and a version number tells every recipient how far behind a
// self-hosted server is. Gmail's web client sends no X-Mailer either.
//
// It was added for #492, a Bluehost outbound filter that dropped mail; that was fixed by
// sending the real hostname in EHLO (smtpTransport.js), not by the header. For a strict host
// that does want one, SMTP_X_MAILER sets the value to send, verbatim.
//
// Own zero-dependency module so every sender (compose, rule forwards) can import it
// without dragging the SMTP stack along, which tests mock.
export function mailerHeader(env = process.env) {
  const value = String(env.SMTP_X_MAILER || '').replace(/[\r\n]+/g, ' ').trim();
  return value || undefined;
}
