import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyRecipientPaste,
  formatRecipient,
  isUnfinishedMailto,
  parseRecipientList,
  quoteRecipientName,
  readPastedRecipientText,
} from './recipientInput.js';

describe('parseRecipientList', () => {
  test('strips bare mailto: prefix case-insensitively and trims whitespace', () => {
    assert.deepEqual(parseRecipientList('mailto:support@example.com'), {
      parts: ['support@example.com'],
      open: false,
      strippedMailto: true,
      cc: [],
      bcc: [],
    });
    assert.deepEqual(parseRecipientList('  MAILTO:support@example.com  '), {
      parts: ['support@example.com'],
      open: false,
      strippedMailto: true,
      cc: [],
      bcc: [],
    });
    assert.deepEqual(parseRecipientList('MailTo: support@example.com'), {
      parts: ['support@example.com'],
      open: false,
      strippedMailto: true,
      cc: [],
      bcc: [],
    });
    assert.deepEqual(parseRecipientList('mailto://support@example.com'), {
      parts: ['support@example.com'],
      open: false,
      strippedMailto: true,
      cc: [],
      bcc: [],
    });
    assert.deepEqual(parseRecipientList('mailto:mailto:support@example.com'), {
      parts: ['support@example.com'],
      open: false,
      strippedMailto: true,
      cc: [],
      bcc: [],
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
      cc: [],
      bcc: [],
    });
    assert.deepEqual(parseRecipientList('Support <mailto:support@example.com?subject=Hi>'), {
      parts: ['Support <support@example.com>'],
      open: false,
      strippedMailto: true,
      cc: [],
      bcc: [],
    });
    assert.deepEqual(parseRecipientList('"Smith, Jane" <mailto:jane@example.com>'), {
      parts: ['"Smith, Jane" <jane@example.com>'],
      open: false,
      strippedMailto: true,
      cc: [],
      bcc: [],
    });
    assert.deepEqual(parseRecipientList('alice@example.com, mailto:bob@example.com'), {
      parts: ['alice@example.com', 'bob@example.com'],
      open: false,
      strippedMailto: true,
      cc: [],
      bcc: [],
    });
  });

  test('returns empty parts when a mailto: link contains no address', () => {
    assert.deepEqual(parseRecipientList('mailto:'), {
      parts: [],
      open: false,
      strippedMailto: true,
      cc: [],
      bcc: [],
    });
    assert.deepEqual(parseRecipientList('mailto:?subject=Hello'), {
      parts: [],
      open: false,
      strippedMailto: true,
      cc: [],
      bcc: [],
    });
  });

  test('leaves plain addresses, quoted names containing mailto:, and open quotes untouched', () => {
    assert.deepEqual(parseRecipientList('mailto@example.com'), {
      parts: ['mailto@example.com'],
      open: false,
      strippedMailto: false,
      cc: [],
      bcc: [],
    });
    assert.deepEqual(parseRecipientList('"mailto: info" <info@example.com>'), {
      parts: ['"mailto: info" <info@example.com>'],
      open: false,
      strippedMailto: false,
      cc: [],
      bcc: [],
    });
    assert.deepEqual(parseRecipientList('"Smith, John" <john@example.com>'), {
      parts: ['"Smith, John" <john@example.com>'],
      open: false,
      strippedMailto: false,
      cc: [],
      bcc: [],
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
      { kind: 'value', value: 'support@example.com', caret: 'support@example.com'.length, cc: [], bcc: [] },
    );
    assert.deepEqual(
      applyRecipientPaste({
        value: '',
        selectionStart: 0,
        selectionEnd: 0,
        pastedText: 'MAILTO:support@example.com?subject=Help',
      }),
      { kind: 'value', value: 'support@example.com', caret: 'support@example.com'.length, cc: [], bcc: [] },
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
      { kind: 'value', value: 'Support <support@example.com>', caret: 9 + 'support@example.com'.length, cc: [], bcc: [] },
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
      { kind: 'value', value: 'support@example.com', caret: 'support@example.com'.length, cc: [], bcc: [] },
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
      { kind: 'chips', recipients: ['alice@example.com', 'bob@example.com'], cc: [], bcc: [] },
    );
    assert.deepEqual(
      applyRecipientPaste({
        value: 'alice@example.com, ',
        selectionStart: 19,
        selectionEnd: 19,
        pastedText: 'mailto:bob@example.com',
      }),
      { kind: 'chips', recipients: ['alice@example.com', 'bob@example.com'], cc: [], bcc: [] },
    );
    assert.deepEqual(
      applyRecipientPaste({
        value: '',
        selectionStart: 0,
        selectionEnd: 0,
        pastedText: 'Ann <ann@example.com>, Bob <bob@example.com>',
      }),
      { kind: 'chips', recipients: ['Ann <ann@example.com>', 'Bob <bob@example.com>'], cc: [], bcc: [] },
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

describe('a mailto URI followed by more recipients (#925 follow-up)', () => {
  test('a named or bare address after the comma is the next recipient, not part of the subject', () => {
    assert.deepEqual(parseRecipientList('mailto:a@example.com?subject=Hi, Bob <b@example.com>').parts,
      ['a@example.com', 'Bob <b@example.com>']);
    assert.deepEqual(parseRecipientList('mailto:a@example.com?subject=Hi, b@example.com').parts,
      ['a@example.com', 'b@example.com']);
    assert.deepEqual(parseRecipientList('mailto:a@example.com, "Lee, Ann" <ann@example.com>').parts,
      ['a@example.com', '"Lee, Ann" <ann@example.com>']);
  });

  test('plain words after a comma stay part of the subject and are dropped with it', () => {
    assert.deepEqual(parseRecipientList('mailto:a@example.com?subject=Hello, world').parts, ['a@example.com']);
    assert.deepEqual(parseRecipientList('mailto:a@example.com?subject=Hi, see you at 5').parts, ['a@example.com']);
    // Not a whole address on its own: an @ inside running text.
    assert.deepEqual(parseRecipientList('mailto:a@example.com?subject=Re, bob@example.com said hi').parts, ['a@example.com']);
  });

  test('an address still carrying URI parameters stays with the URI', () => {
    assert.deepEqual(parseRecipientList('mailto:a@example.com, b@example.com?subject=Hi').parts, ['a@example.com', 'b@example.com']);
    assert.deepEqual(parseRecipientList('mailto:a@example.com, b%40example.com').parts, ['a@example.com', 'b@example.com']);
  });

  test('a comma inside the URI itself never splits it', () => {
    assert.deepEqual(parseRecipientList('mailto:a@example.com?to=b@example.com,c@example.com&subject=Hi').parts,
      ['a@example.com', 'b@example.com', 'c@example.com']);
    assert.deepEqual(parseRecipientList('mailto:a@example.com?subject=x,b@example.com').parts, ['a@example.com']);
  });

  test('pasting it into an empty field gives both chips', () => {
    assert.deepEqual(
      applyRecipientPaste({ value: '', selectionStart: 0, selectionEnd: 0, pastedText: 'mailto:a@example.com?subject=Hi, Bob <b@example.com>' }),
      { kind: 'chips', recipients: ['a@example.com', 'Bob <b@example.com>'], cc: [], bcc: [] },
    );
  });

  test('stays linear on hostile input', () => {
    const t0 = performance.now();
    for (const input of [
      'mailto:a?subject=x,' + ' '.repeat(50000) + 'b@c',
      'mailto:a?subject=x,' + '<'.repeat(50000) + 'b@c>',
      'mailto:a?subject=x,' + 'a@'.repeat(50000),
      'mailto:a?subject=x' + ', x'.repeat(30000),
      'mailto:a?subject=x,' + 'b'.repeat(50000) + '@' + 'c'.repeat(50000) + ' ',
    ]) parseRecipientList(input);
    const ms = performance.now() - t0;
    assert.ok(ms < 500, `${ms.toFixed(0)} ms`);
  });
});

describe('isUnfinishedMailto', () => {
  test('a mailto: prefix still waiting for its address', () => {
    for (const s of ['mailto:', ' MAILTO: ', 'mailto://', 'mailto:?subject=Hi']) assert.equal(isUnfinishedMailto(s), true, s);
  });
  test('anything else', () => {
    for (const s of ['', '   ', 'a@example.com', 'mailto:a@example.com', 'mail', ',', null, undefined, 42]) assert.equal(isUnfinishedMailto(s), false, String(s));
  });
});

// A mailto: link names Cc and Bcc recipients too, for those fields (the composer puts them there).
describe('cc and bcc of a mailto: link', () => {
  test('are collected apart from the To recipients, plus-addresses and encoded names intact', () => {
    const parsed = parseRecipientList('mailto:a@example.com?cc=b@example.com,Carol%20%3Cc@example.com%3E&bcc=d+tag@example.com&subject=Hi');
    assert.deepEqual(parsed.parts, ['a@example.com']);
    assert.deepEqual(parsed.cc, ['b@example.com', 'Carol <c@example.com>']);
    assert.deepEqual(parsed.bcc, ['d+tag@example.com']);
  });

  test('keys are matched without case, repeated keys add up, and empty values are skipped', () => {
    const parsed = parseRecipientList('mailto:a@example.com?CC=b@example.com&cc=&Bcc=c@example.com&bcc=d@example.com');
    assert.deepEqual(parsed.cc, ['b@example.com']);
    assert.deepEqual(parsed.bcc, ['c@example.com', 'd@example.com']);
  });

  test('come from every mailto: in a list, a named one, an angle-bracketed one, and a nested to=', () => {
    const parsed = parseRecipientList('mailto:a@example.com?cc=x@example.com, Bob <mailto:b@example.com?bcc=y@example.com>, <mailto:c@example.com?cc=z@example.com>');
    assert.deepEqual(parsed.parts, ['a@example.com', 'Bob <b@example.com>', 'c@example.com']);
    assert.deepEqual(parsed.cc, ['x@example.com', 'z@example.com']);
    assert.deepEqual(parsed.bcc, ['y@example.com']);
    const nested = parseRecipientList('mailto:?to=mailto%3Aa%40example.com%3Fcc%3Db%40example.com');
    assert.deepEqual(nested.parts, ['a@example.com']);
    assert.deepEqual(nested.cc, ['b@example.com']);
  });

  test('in a list of links, a comma inside one link\'s cc or bcc list stays in it', () => {
    const parsed = parseRecipientList('mailto:x@example.com, mailto:y@example.com?cc=b@example.com,z@example.com&bcc=h1@example.com,h2@example.com');
    assert.deepEqual(parsed.parts, ['x@example.com', 'y@example.com']);
    assert.deepEqual(parsed.cc, ['b@example.com', 'z@example.com']);
    assert.deepEqual(parsed.bcc, ['h1@example.com', 'h2@example.com']);
  });

  test('a Bcc recipient never becomes a visible one, whatever follows the link', () => {
    for (const s of [
      'mailto:a@example.com?bcc=h1@example.com,h2@example.com, b@example.com',
      'mailto:a@example.com?bcc=h1@example.com,h2@example.com,mailto:b@example.com',
      'Ann <a@example.com>, mailto:c@example.com?bcc=h1@example.com,h2@example.com',
      'mailto:c@example.com?bcc=h1@example.com,h2@example.com\nb@example.com',
    ]) {
      const parsed = parseRecipientList(s);
      assert.ok(!parsed.parts.some(p => /h[12]@/.test(p)), `${s} -> ${parsed.parts}`);
      assert.deepEqual(parsed.bcc, ['h1@example.com', 'h2@example.com'], s);
    }
  });

  test('a mailto: right after a comma still starts the next link', () => {
    const parsed = parseRecipientList('mailto:a@example.com?to=b@example.com,c@example.com,mailto:d@example.com');
    assert.deepEqual(parsed.parts, ['a@example.com', 'b@example.com', 'c@example.com', 'd@example.com']);
  });

  test('stays linear on links full of question marks and commas', () => {
    const started = Date.now();
    parseRecipientList(`mailto:a@example.com, mailto:b?${'?,x'.repeat(100000)}`);
    parseRecipientList(`${'mailto:?a,'.repeat(50000)}`);
    parseRecipientList(`mailto:a, ${' mailto:b?c'.repeat(30000)}`);
    assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`);
  });

  test('a mailto: inside a cc value is not followed', () => {
    const parsed = parseRecipientList('mailto:a@example.com?cc=mailto%3Ab%40example.com');
    assert.deepEqual(parsed.cc, []);
  });

  test('plain text and plain lists have none', () => {
    for (const s of ['a@example.com', 'Ann <a@example.com>, b@example.com', 'cc=b@example.com', '']) {
      const parsed = parseRecipientList(s);
      assert.deepEqual([parsed.cc, parsed.bcc], [[], []], s);
    }
  });

  test('a paste hands them over with either kind of result', () => {
    assert.deepEqual(
      applyRecipientPaste({ value: '', selectionStart: 0, selectionEnd: 0, pastedText: 'mailto:a@example.com?cc=b@example.com&bcc=c@example.com' }),
      { kind: 'value', value: 'a@example.com', caret: 'a@example.com'.length, cc: ['b@example.com'], bcc: ['c@example.com'] },
    );
    assert.deepEqual(
      applyRecipientPaste({ value: 'x@example.com, ', selectionStart: 15, selectionEnd: 15, pastedText: 'mailto:a@example.com?cc=b@example.com' }),
      { kind: 'chips', recipients: ['x@example.com', 'a@example.com'], cc: ['b@example.com'], bcc: [] },
    );
    // Typed "mailto:" and then the rest pasted after it.
    assert.deepEqual(
      applyRecipientPaste({ value: 'mailto:', selectionStart: 7, selectionEnd: 7, pastedText: 'a@example.com?bcc=c@example.com' }),
      { kind: 'value', value: 'a@example.com', caret: 'a@example.com'.length, cc: [], bcc: ['c@example.com'] },
    );
  });

  test('a link with only cc or bcc is finished, not waiting for an address', () => {
    assert.equal(isUnfinishedMailto('mailto:?cc=b@example.com'), false);
    assert.equal(isUnfinishedMailto('mailto:?bcc=b@example.com'), false);
    assert.equal(isUnfinishedMailto('mailto:?subject=Hi&cc='), true);
  });

  test('stays linear on a long cc list', () => {
    const list = Array.from({ length: 20000 }, (_, i) => `u${i}@example.com`).join(',');
    const started = Date.now();
    const parsed = parseRecipientList(`mailto:a@example.com?cc=${list}&bcc=${list}`);
    assert.equal(parsed.cc.length, 20000);
    assert.ok(Date.now() - started < 500, `took ${Date.now() - started} ms`);
  });
});

describe('formatRecipient (#224, #956)', () => {
  test('quotes a name with a comma, quote or angle bracket, and leaves a plain one alone', () => {
    assert.equal(formatRecipient('Vries, Jan de', 'jan@example.org'), '"Vries, Jan de" <jan@example.org>');
    assert.equal(formatRecipient('Jan "JD" de Vries', 'jan@example.org'), '"Jan JD de Vries" <jan@example.org>');
    assert.equal(formatRecipient('a<b', 'x@example.org'), '"a<b" <x@example.org>');
    assert.equal(formatRecipient('Jan de Vries', 'jan@example.org'), 'Jan de Vries <jan@example.org>');
  });
  test('falls back to the address or the name, and flattens line breaks', () => {
    assert.equal(formatRecipient('', 'jan@example.org'), 'jan@example.org');
    assert.equal(formatRecipient(null, 'jan@example.org'), 'jan@example.org');
    assert.equal(formatRecipient('Jan', ''), 'Jan');
    assert.equal(formatRecipient('Jan\r\nde Vries', 'jan@example.org'), 'Jan de Vries <jan@example.org>');
  });
  test('stays one recipient when a list of them is joined and split again', () => {
    const joined = [formatRecipient('Vries, Jan de', 'jan@example.org'), formatRecipient('Ann', 'ann@example.org')].join(', ');
    assert.deepEqual(parseRecipientList(joined).parts, ['"Vries, Jan de" <jan@example.org>', 'Ann <ann@example.org>']);
  });
});

describe('quoteRecipientName (#956)', () => {
  test('quotes the name of one recipient saved with an unquoted comma', () => {
    assert.equal(quoteRecipientName('Vries, Jan de <jan@example.org>'), '"Vries, Jan de" <jan@example.org>');
    assert.equal(quoteRecipientName('  Vries, Jan de   <jan@example.org> '), '"Vries, Jan de" <jan@example.org>');
  });
  test('leaves everything else as it was', () => {
    for (const text of [
      '"Vries, Jan de" <jan@example.org>',
      'Jan de Vries <jan@example.org>',
      'jan@example.org',
      'a@example.org, B <b@example.org>',
      'Ann <ann@example.org>, Ben <ben@example.org>',
      'Vries, Jan de',
      'Vries, Jan <jan example.org>',
      'Vries, Jan <@example.org>',
    ]) assert.equal(quoteRecipientName(text), text);
  });
  test('stays linear on a long run of commas and spaces', () => {
    const started = Date.now();
    for (const text of [', '.repeat(200000), `${', '.repeat(200000)}<a@b.test>`, `a,${' '.repeat(200000)}<${'@'.repeat(200000)} >`]) quoteRecipientName(text);
    assert.ok(Date.now() - started < 500, `took ${Date.now() - started} ms`);
  });
});
