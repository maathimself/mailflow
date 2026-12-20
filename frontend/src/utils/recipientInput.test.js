import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyRecipientPaste,
  parseRecipientList,
  readPastedRecipientText,
} from './recipientInput.js';

describe('parseRecipientList', () => {
  test('strips bare mailto: prefix case-insensitively and trims whitespace', () => {
    assert.deepEqual(parseRecipientList('mailto:support@example.com'), {
      parts: ['support@example.com'],
      open: false,
      strippedMailto: true,
    });
    assert.deepEqual(parseRecipientList('  MAILTO:support@example.com  '), {
      parts: ['support@example.com'],
      open: false,
      strippedMailto: true,
    });
    assert.deepEqual(parseRecipientList('MailTo: support@example.com'), {
      parts: ['support@example.com'],
      open: false,
      strippedMailto: true,
    });
    assert.deepEqual(parseRecipientList('mailto://support@example.com'), {
      parts: ['support@example.com'],
      open: false,
      strippedMailto: true,
    });
    assert.deepEqual(parseRecipientList('mailto:mailto:support@example.com'), {
      parts: ['support@example.com'],
      open: false,
      strippedMailto: true,
    });
  });

  test('strips query parameters from mailto: links while extracting ?to= addresses', () => {
    assert.deepEqual(parseRecipientList('mailto:support@example.com?subject=Billing%20help&body=Hi').parts, [
      'support@example.com',
    ]);
    assert.deepEqual(parseRecipientList('mailto:support@example.com?subject=Hello, world').parts, [
      'support@example.com',
    ]);
    assert.deepEqual(parseRecipientList('mailto:?to=support@example.com&subject=Help').parts, [
      'support@example.com',
    ]);
    assert.deepEqual(
      parseRecipientList('mailto:alice@example.com?to=bob+tag@example.com,carol@example.com&subject=Hello, world').parts,
      ['alice@example.com', 'bob+tag@example.com', 'carol@example.com'],
    );
    assert.deepEqual(parseRecipientList('mailto:support@example.com#section').parts, [
      'support@example.com',
    ]);
  });

  test('decodes percent-encoded addresses and preserves quoted commas', () => {
    assert.deepEqual(parseRecipientList('mailto:alice%2Btag%40example.com').parts, [
      'alice+tag@example.com',
    ]);
    assert.deepEqual(parseRecipientList('mailto:Alice%20Smith%20%3Calice%40example.com%3E').parts, [
      'Alice Smith <alice@example.com>',
    ]);
    assert.deepEqual(parseRecipientList('mailto:%22Smith%2C%20John%22%20%3Cjohn%40example.com%3E').parts, [
      '"Smith, John" <john@example.com>',
    ]);
    // Malformed percent encoding does not throw.
    assert.deepEqual(parseRecipientList('mailto:bad%ZZ@example.com').parts, [
      'bad%ZZ@example.com',
    ]);
  });

  test('splits comma- and newline-separated mailto: lists and angle-bracketed mailto: links', () => {
    assert.deepEqual(parseRecipientList('mailto:alice@example.com,bob@example.com').parts, [
      'alice@example.com',
      'bob@example.com',
    ]);
    assert.deepEqual(parseRecipientList('mailto:alice@example.com, mailto:bob@example.com').parts, [
      'alice@example.com',
      'bob@example.com',
    ]);
    assert.deepEqual(parseRecipientList('mailto:alice@example.com?subject=Hi, mailto:bob@example.com?subject=Bye').parts, [
      'alice@example.com',
      'bob@example.com',
    ]);
    assert.deepEqual(parseRecipientList('mailto:alice@example.com?subject=Hi\nbob@example.com').parts, [
      'alice@example.com',
      'bob@example.com',
    ]);
    assert.deepEqual(parseRecipientList('<mailto:support@example.com>'), {
      parts: ['support@example.com'],
      open: false,
      strippedMailto: true,
    });
    assert.deepEqual(parseRecipientList('Support <mailto:support@example.com?subject=Hi>'), {
      parts: ['Support <support@example.com>'],
      open: false,
      strippedMailto: true,
    });
    assert.deepEqual(parseRecipientList('"Smith, Jane" <mailto:jane@example.com>'), {
      parts: ['"Smith, Jane" <jane@example.com>'],
      open: false,
      strippedMailto: true,
    });
    assert.deepEqual(parseRecipientList('alice@example.com, mailto:bob@example.com'), {
      parts: ['alice@example.com', 'bob@example.com'],
      open: false,
      strippedMailto: true,
    });
  });

  test('returns empty parts when a mailto: link contains no address', () => {
    assert.deepEqual(parseRecipientList('mailto:'), {
      parts: [],
      open: false,
      strippedMailto: true,
    });
    assert.deepEqual(parseRecipientList('mailto:?subject=Hello'), {
      parts: [],
      open: false,
      strippedMailto: true,
    });
  });

  test('leaves plain addresses, quoted names containing mailto:, and open quotes untouched', () => {
    assert.deepEqual(parseRecipientList('mailto@example.com'), {
      parts: ['mailto@example.com'],
      open: false,
      strippedMailto: false,
    });
    assert.deepEqual(parseRecipientList('"mailto: info" <info@example.com>'), {
      parts: ['"mailto: info" <info@example.com>'],
      open: false,
      strippedMailto: false,
    });
    assert.deepEqual(parseRecipientList('"Smith, John" <john@example.com>'), {
      parts: ['"Smith, John" <john@example.com>'],
      open: false,
      strippedMailto: false,
    });
    assert.equal(parseRecipientList('"Smith').open, true);
    assert.equal(parseRecipientList('Jane <jane@example.com').open, true);
  });
});

describe('readPastedRecipientText', () => {
  test('prefers text/plain and falls back to text/uri-list ignoring comment lines', () => {
    assert.equal(
      readPastedRecipientText({ getData: (t) => (t === 'text/plain' ? 'mailto:a@example.com' : '') }),
      'mailto:a@example.com',
    );
    assert.equal(
      readPastedRecipientText({
        getData: (t) => (t === 'text/uri-list' ? '# comment\r\nmailto:a@example.com\r\nmailto:b@example.com\r\n' : ''),
      }),
      'mailto:a@example.com, mailto:b@example.com',
    );
  });
});

describe('applyRecipientPaste', () => {
  test('strips mailto: when pasting a single address into an empty field', () => {
    assert.deepEqual(
      applyRecipientPaste({ value: '', selectionStart: 0, selectionEnd: 0, pastedText: 'mailto:support@example.com' }),
      { kind: 'value', value: 'support@example.com', caret: 'support@example.com'.length },
    );
    assert.deepEqual(
      applyRecipientPaste({
        value: '',
        selectionStart: 0,
        selectionEnd: 0,
        pastedText: 'MAILTO:support@example.com?subject=Help',
      }),
      { kind: 'value', value: 'support@example.com', caret: 'support@example.com'.length },
    );
  });

  test('splices a pasted mailto: cleanly into existing input text and places caret after it', () => {
    assert.deepEqual(
      applyRecipientPaste({
        value: 'Support <>',
        selectionStart: 9,
        selectionEnd: 9,
        pastedText: 'mailto:support@example.com',
      }),
      { kind: 'value', value: 'Support <support@example.com>', caret: 9 + 'support@example.com'.length },
    );
  });

  test('strips a previously typed mailto: prefix when the email address is pasted after it', () => {
    assert.deepEqual(
      applyRecipientPaste({
        value: 'mailto:',
        selectionStart: 7,
        selectionEnd: 7,
        pastedText: 'support@example.com',
      }),
      { kind: 'value', value: 'support@example.com', caret: 'support@example.com'.length },
    );
  });

  test('splits multiple recipients into chips on paste (with or without mailto:)', () => {
    assert.deepEqual(
      applyRecipientPaste({
        value: '',
        selectionStart: 0,
        selectionEnd: 0,
        pastedText: 'mailto:alice@example.com,bob@example.com',
      }),
      { kind: 'chips', recipients: ['alice@example.com', 'bob@example.com'] },
    );
    assert.deepEqual(
      applyRecipientPaste({
        value: 'alice@example.com, ',
        selectionStart: 19,
        selectionEnd: 19,
        pastedText: 'mailto:bob@example.com',
      }),
      { kind: 'chips', recipients: ['alice@example.com', 'bob@example.com'] },
    );
    assert.deepEqual(
      applyRecipientPaste({
        value: '',
        selectionStart: 0,
        selectionEnd: 0,
        pastedText: 'Ann <ann@example.com>, Bob <bob@example.com>',
      }),
      { kind: 'chips', recipients: ['Ann <ann@example.com>', 'Bob <bob@example.com>'] },
    );
  });

  test('returns null for a plain single-address paste so native paste handles it', () => {
    assert.equal(
      applyRecipientPaste({ value: '', selectionStart: 0, selectionEnd: 0, pastedText: 'support@example.com' }),
      null,
    );
  });
});

describe('parseRecipientList on hostile input', () => {
  const timed = fn => { const t = performance.now(); fn(); return performance.now() - t; };

  test('long runs of spaces parse in linear time', () => {
    const spaces = ' '.repeat(50000);
    for (const input of [
      `a${spaces}b`,
      `n${spaces}<mailto:x`,
      `mailto:a@x.com,${spaces}x`,
      `Name${spaces}<mailto:a@x.com>`,
    ]) {
      const ms = timed(() => parseRecipientList(input));
      assert.ok(ms < 200, `${ms.toFixed(0)} ms for ${JSON.stringify(input.slice(0, 20))}...`);
    }
  });

  test('a named mailto still keeps its display name', () => {
    assert.deepEqual(parseRecipientList('Ann Lee <mailto:ann@example.com>').parts, ['Ann Lee <ann@example.com>']);
    assert.deepEqual(parseRecipientList('Ann Lee < mailto:ann%40example.com >').parts, ['Ann Lee <ann@example.com>']);
  });

  test('deeply nested to= values neither overflow the stack nor become recipients', () => {
    const nested = 'mailto:?to='.repeat(2000) + 'a@example.com';
    assert.doesNotThrow(() => parseRecipientList(nested));
    const shallow = parseRecipientList('mailto:?to=mailto:%3Fto%3Db@example.com');
    assert.deepEqual(shallow.parts, ['b@example.com']);
  });
});
