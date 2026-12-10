import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { mentionsAttachment, writtenHtmlText, writtenText } from './attachmentReminder.js';

const KEYWORDS = 'attach|attached|attachment|attachments|see attached|find attached|enclosed|please find'.split('|');
const { DOMParser } = new JSDOM('').window;
const parse = s => new DOMParser().parseFromString(s, 'text/html');
const asks = text => mentionsAttachment(text, KEYWORDS);

test('plain text: what was written, up to the quote', () => {
  // A plain-text reply as MailFlow saves it, reopened.
  const reply = 'Thanks, sounds good.\n\n---\nOn 12/8/2026, 9:00 AM, Ann <ann@x.z> wrote:\n> The attachment is the contract.';
  assert.equal(asks(writtenText(reply)), false);
  assert.equal(asks(writtenText('Here is the attachment.\n\n---\nOn 12/8/2026, Ann wrote:\n> Thanks')), true);
  // Another client's "> " lines without a header, and forward and Outlook headers.
  assert.equal(asks(writtenText('Agreed.\n> please find the file attached')), false);
  assert.equal(asks(writtenText('FYI\n\n---------- Forwarded message ----------\nSubject: Attachment')), false);
  assert.equal(asks(writtenText('FYI\n-----Original Message-----\nsee attached')), false);
  assert.equal(asks(writtenText('I attached it.')), true);
});

test('HTML source: blockquotes left out, read up to the quote header', () => {
  assert.equal(asks(writtenHtmlText('<p>Thanks</p><blockquote><p>see attached</p></blockquote>', { parse })), false);
  assert.equal(asks(writtenHtmlText('<p>Thanks</p><p>On Mon, Ann wrote:</p><div>the attachment</div>', { parse })), false);
  assert.equal(asks(writtenHtmlText('<p>Hi,<br>the file is attached</p><blockquote>x</blockquote>', { parse })), true);
});
