import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { JSDOM } from 'jsdom';
import { transform } from 'sucrase';

registerHooks({ load(url, context, nextLoad) {
  if (url.endsWith('/store/index.js')) return { format: 'module', shortCircuit: true, source: 'export const useStore = selector => selector(globalThis.avatarState);' };
  if (url.endsWith('.jsx')) return { format: 'module', shortCircuit: true, source: transform(readFileSync(new URL(url), 'utf8'), { transforms: ['jsx'], jsxRuntime: 'automatic', filePath: url }).code };
  return nextLoad(url, context);
} });
const dom = new JSDOM('<div id="root"></div>', { url: 'https://mail.example.invalid' });
Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
const React = await import('react');
const { createRoot } = await import('react-dom/client');
const Avatar = (await import('./SenderAvatarImage.jsx')).default;

test('Gmail BIMI falls back on error and is absent for other layouts or disabled images', async () => {
  const root = createRoot(document.getElementById('root'));
  const props = { email: 'sender@brand.example', hasContactPhoto: false, bimiMessageId: 'message-1', cacheOnly: true };
  globalThis.avatarState = { layout: 'gmail', senderFaviconsLoaded: true, senderFavicons: true };
  await React.act(async () => root.render(React.createElement(Avatar, props)));
  assert.equal(Boolean(document.querySelector('img[src^="/api/mail/messages/message-1/bimi"]')), true);
  const oldRequest = document.querySelector('img');
  globalThis.avatarState = { ...globalThis.avatarState, bimiRevision: 1 };
  await React.act(async () => root.render(React.createElement(Avatar, props)));
  assert.notEqual(document.querySelector('img').src, oldRequest.src);
  await React.act(async () => oldRequest.dispatchEvent(new dom.window.Event('load')));
  await React.act(async () => oldRequest.dispatchEvent(new dom.window.Event('error')));
  assert.equal(Boolean(document.querySelector('img[src*="/bimi"]')), true);
  await React.act(async () => document.querySelector('img').dispatchEvent(new dom.window.Event('error')));
  assert.equal(Boolean(document.querySelector('img[src*="cacheOnly=1"]')), true);
  await React.act(async () => document.querySelector('img').dispatchEvent(new dom.window.Event('load')));
  await React.act(async () => root.render(React.createElement(Avatar, { ...props })));
  assert.equal(Boolean(document.querySelector('img[src*="/bimi"]')), false);
  globalThis.avatarState = { ...globalThis.avatarState, bimiRevision: 2 };
  await React.act(async () => root.render(React.createElement(Avatar, props)));
  assert.equal(Boolean(document.querySelector('img[src*="/bimi"]')), true);
  const successful = document.querySelector('img');
  await React.act(async () => successful.dispatchEvent(new dom.window.Event('load')));
  globalThis.avatarState = { ...globalThis.avatarState, bimiRevision: 3 };
  await React.act(async () => root.render(React.createElement(Avatar, props)));
  assert.equal(document.querySelector('img'), successful);
  globalThis.avatarState = { ...globalThis.avatarState, layout: 'classic' };
  await React.act(async () => root.render(React.createElement(Avatar, props)));
  assert.equal(Boolean(document.querySelector('img[src*="/bimi"]')), false);
  globalThis.avatarState = { ...globalThis.avatarState, layout: 'gmail', senderFavicons: false };
  await React.act(async () => root.render(React.createElement(Avatar, props)));
  assert.equal(Boolean(document.querySelector('img[src*="/bimi"]')), false);
  await React.act(async () => root.unmount());

});

test('a loaded contact photo stays stable across BIMI revisions', async () => {
  const root = createRoot(document.getElementById('root'));
  const props = { email: 'sender@brand.example', hasContactPhoto: true, bimiMessageId: 'message-1', cacheOnly: true };
  globalThis.avatarState = { layout: 'gmail', senderFaviconsLoaded: true, senderFavicons: true, bimiRevision: 0 };
  await React.act(async () => root.render(React.createElement(Avatar, props)));
  const photo = document.querySelector('img');
  globalThis.avatarState = { ...globalThis.avatarState, bimiRevision: 1 };
  await React.act(async () => root.render(React.createElement(Avatar, props)));
  assert.equal(document.querySelector('img'), photo);
  await React.act(async () => photo.dispatchEvent(new dom.window.Event('load')));
  globalThis.avatarState = { ...globalThis.avatarState, bimiRevision: 2 };
  await React.act(async () => root.render(React.createElement(Avatar, props)));
  assert.equal(document.querySelector('img'), photo);
  await React.act(async () => root.unmount());
});

test('a loaded Gravatar does not block a ready BIMI logo', async () => {
  const root = createRoot(document.getElementById('root'));
  const props = { email: 'sender@brand.example', hasContactPhoto: false, bimiMessageId: 'message-1', cacheOnly: true };
  globalThis.avatarState = { layout: 'gmail', senderFaviconsLoaded: true, senderFavicons: true, gravatarAvatars: true, bimiRevision: 0 };
  await React.act(async () => root.render(React.createElement(Avatar, props)));
  await React.act(async () => document.querySelector('img').dispatchEvent(new dom.window.Event('error')));
  assert.match(document.querySelector('img').getAttribute('src'), /gravatar.*cacheOnly=1/);
  await React.act(async () => document.querySelector('img').dispatchEvent(new dom.window.Event('load')));
  globalThis.avatarState = { ...globalThis.avatarState, bimiRevision: 1 };
  await React.act(async () => root.render(React.createElement(Avatar, props)));
  assert.match(document.querySelector('img').getAttribute('src'), /\/bimi\?revision=1/);
  await React.act(async () => root.unmount());
});
