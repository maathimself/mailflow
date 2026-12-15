// Render test for the sender avatar's verified brand logo: the logo is asked for only when the
// message's account has the setting on, and a failed logo falls through to the next candidate.

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { JSDOM } from 'jsdom';
import { transform } from 'sucrase';

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.json')) {
      return { format: 'module', shortCircuit: true, source: `export default ${readFileSync(new URL(url), 'utf8')}` };
    }
    const shimViteEnv = (code) => code.replaceAll('import.meta.env', 'globalThis.__VITE_ENV__');
    if (url.endsWith('.jsx')) {
      const out = transform(readFileSync(new URL(url), 'utf8'), { transforms: ['jsx'], jsxRuntime: 'automatic', filePath: url });
      return { format: 'module', shortCircuit: true, source: shimViteEnv(out.code) };
    }
    if (url.startsWith('file:') && url.endsWith('.js')) {
      const code = readFileSync(new URL(url), 'utf8');
      if (code.includes('import.meta.env')) return { format: 'module', shortCircuit: true, source: shimViteEnv(code) };
    }
    return nextLoad(url, context);
  },
});

const dom = new JSDOM('<div id="root"></div>', { url: 'https://mail.example.invalid', pretendToBeVisual: true });
Object.assign(globalThis, {
  window: dom.window, document: dom.window.document, localStorage: dom.window.localStorage,
  CustomEvent: dom.window.CustomEvent, Node: dom.window.Node, Element: dom.window.Element,
  HTMLElement: dom.window.HTMLElement, getComputedStyle: dom.window.getComputedStyle,
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  IS_REACT_ACT_ENVIRONMENT: true,
});
dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
globalThis.__VITE_ENV__ = { MODE: 'test', DEV: false, PROD: true };
globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '' });

const React = await import('react');
const { createRoot } = await import('react-dom/client');
const { useStore } = await import('../store/index.js');
const SenderAvatarImage = (await import('./SenderAvatarImage.jsx')).default;

const MESSAGE_ID = '11111111-1111-4111-8111-111111111111';
const BIMI_SRC = `/api/mail/messages/${MESSAGE_ID}/bimi`;

describe('SenderAvatarImage: verified brand logo', () => {
  let root;
  const render = async (props) => {
    root ??= createRoot(document.getElementById('root'));
    await React.act(async () => root.render(React.createElement(SenderAvatarImage, {
      email: 'news@brand.example', hasContactPhoto: false, messageId: MESSAGE_ID, accountId: 'acct', ...props,
    })));
    return document.querySelector('img');
  };
  const fail = (img) => React.act(async () => { img.dispatchEvent(new window.Event('error')); });

  beforeEach(() => {
    useStore.setState({
      accounts: [{ id: 'acct', bimi_logos: true }],
      gravatarAvatars: false, senderFavicons: false, senderFaviconsLoaded: true,
    });
  });
  afterEach(() => React.act(async () => { root.unmount(); root = undefined; }));

  test('asks MailFlow for the logo when the account has the setting on', async () => {
    const img = await render();
    assert.equal(img.getAttribute('src'), BIMI_SRC);
    assert.equal(img.style.background, 'var(--bg-elevated)');
  });

  test('a missing logo falls through to initials', async () => {
    useStore.setState({ senderFavicons: true, gravatarAvatars: true });
    const img = await render();
    await fail(img);
    assert.equal(document.querySelector('img'), null);
    assert.equal(await render({ messageId: undefined }), null);
  });

  test('accounts without the setting, and views without an account, use fallback images', async () => {
    for (const accounts of [[{ id: 'acct', bimi_logos: false }], [{ id: 'acct' }], [{ id: 'other', bimi_logos: true }], []]) {
      await React.act(async () => useStore.setState({ accounts }));
      assert.equal(await render(), null, JSON.stringify(accounts));
    }

    await React.act(async () => useStore.setState({ accounts: [{ id: 'acct', bimi_logos: false }], senderFavicons: true, gravatarAvatars: true }));
    assert.equal((await render()).getAttribute('src'), '/api/contacts/gravatar?email=news%40brand.example');
    await React.act(async () => useStore.setState({ gravatarAvatars: false }));
    assert.equal((await render({ accountId: undefined, messageId: undefined })).getAttribute('src'), '/api/sender-favicons/brand.example');
  });
});
