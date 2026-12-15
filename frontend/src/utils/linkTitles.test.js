import { test } from 'node:test';
import assert from 'node:assert/strict';
import { linkDestination } from './linkTitles.js';

test('the address a click opens, as the browser reads it', () => {
  assert.equal(linkDestination('https://example.invalid/a?b=1'), 'https://example.invalid/a?b=1');
  assert.equal(linkDestination('//example.invalid/x'), 'https://example.invalid/x');
  assert.equal(linkDestination('HTTP://Example.INVALID'), 'http://example.invalid/');
  // A look-alike domain shows as what it is.
  assert.match(linkDestination('https://раypal.com/login'), /^https:\/\/xn--[a-z0-9-]+\.com\/login$/);
  assert.equal(linkDestination('mailto:a@example.invalid'), 'mailto:a@example.invalid');
  for (const href of ['javascript:alert(1)', '/relative', '#top', '', 'https://', null]) assert.equal(linkDestination(href), null, String(href));
});
