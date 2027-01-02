// Render test for the account form's automatic Cc and Bcc lists (#491).
//
// The parsing is unit-tested in utils/autoRecipients.test.js. What only a render shows is the
// wiring: the fields show the saved lists, and Save sends both of them. A list the user did not
// touch has to go back as saved, or every unrelated edit, such as a new colour, would clear it.
//
// Same loader hooks as ProfileModal.render.test.js: node --test cannot parse JSX, and
// react-i18next is stubbed so t() returns its key.

import { test, describe, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { JSDOM } from 'jsdom';
import { transform } from 'sucrase';

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('react-i18next/dist/es/index.js') || url.endsWith('/react-i18next')) {
      return { format: 'module', shortCircuit: true, source: [
        'export const useTranslation = () => ({ t: (k) => k, i18n: { language: "en", changeLanguage: () => {} } });',
        'export const initReactI18next = { type: "3rdParty", init: () => {} };',
        'export const Trans = ({ children }) => children ?? null;',
        'export const I18nextProvider = ({ children }) => children ?? null;',
        'export default { useTranslation, initReactI18next };',
      ].join('\n') };
    }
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
const { api } = await import('../utils/api.js');
const AdminPanel = (await import('./AdminPanel.jsx')).default;

const ACCOUNT = {
  id: 'acct', name: 'Work', email_address: 'me@example.invalid', color: '#6366f1',
  imap_host: 'imap.example.invalid', imap_port: 993, auth_user: 'me@example.invalid',
  smtp_host: 'smtp.example.invalid', smtp_port: 587, smtp_tls: 'STARTTLS',
  auto_cc_addresses: ['boss@example.invalid'], auto_bcc_addresses: ['me@example.invalid'],
};

describe('Gmail layout appearance card', () => {
  let root;
  afterEach(() => React.act(async () => root?.unmount()));

  test('shows its header preview and switches layouts without changing theme or fonts', async () => {
    api.admin.getSettings = async () => ({ settings: {} });
    api.getUnreadCounts = async () => ({});
    useStore.setState({
      user: { id: 'u1' }, accounts: [ACCOUNT], adminTab: 'appearance',
      layout: 'comfortable', theme: 'light', fontSet: 'system', fontSize: 120,
    });
    root = createRoot(document.getElementById('root'));
    await React.act(async () => root.render(React.createElement(AdminPanel)));
    const click = button => React.act(async () => {
      assert.ok(button, 'the requested appearance control exists');
      button.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    });
    await click([...document.querySelectorAll('button')].find(button => button.textContent === 'admin.appearance.layout'));
    const card = key => [...document.querySelectorAll('button[aria-pressed]')]
      .find(button => button.textContent.includes(`messageList.layouts.${key}.label`));
    const gmail = card('gmail');
    assert.ok(gmail?.querySelector('svg[data-layout-preview="gmail"]'), 'Gmail has a distinct header-and-list preview');
    assert.equal(gmail.getAttribute('aria-pressed'), 'false');
    await click(gmail);
    assert.equal(useStore.getState().layout, 'gmail');
    assert.equal(localStorage.getItem('mailflow_layout'), 'gmail');
    assert.equal(card('gmail').getAttribute('aria-pressed'), 'true');
    await click(card('comfortable'));
    assert.equal(useStore.getState().layout, 'comfortable');
    assert.equal(card('gmail').getAttribute('aria-pressed'), 'false');
    const { theme, fontSet, fontSize } = useStore.getState();
    assert.deepEqual({ theme, fontSet, fontSize }, { theme: 'light', fontSet: 'system', fontSize: 120 });
  });
});

describe('Superhuman layout appearance card', () => {
  let root;
  afterEach(() => React.act(async () => root?.unmount()));

  test('previews a narrow rail of dots and single-line rows, unlike List first', async () => {
    api.admin.getSettings = async () => ({ settings: {} });
    api.getUnreadCounts = async () => ({});
    useStore.setState({ user: { id: 'u1' }, accounts: [ACCOUNT], adminTab: 'appearance', layout: 'comfortable' });
    root = createRoot(document.getElementById('root'));
    await React.act(async () => root.render(React.createElement(AdminPanel)));
    await React.act(async () => {
      [...document.querySelectorAll('button')].find(button => button.textContent === 'admin.appearance.layout')
        .dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    });
    const preview = key => [...document.querySelectorAll('button[aria-pressed]')]
      .find(button => button.textContent.includes(`messageList.layouts.${key}.label`))?.querySelector('svg');
    const superhuman = preview('superhuman');
    assert.ok(superhuman, 'Superhuman has a card with a preview');
    assert.equal(superhuman.querySelectorAll('circle').length, 3, 'three dots in the rail');
    assert.ok([...superhuman.querySelectorAll('rect')].some(rect => rect.getAttribute('width') === '8'), 'the rail is 8px wide');
    const topStrip = svg => [...svg.querySelectorAll('line')].filter(line => line.getAttribute('y1') === line.getAttribute('y2') && Number(line.getAttribute('y1')) <= 8);
    assert.equal(topStrip(superhuman).length, 1, 'a thin tab strip tops the content');
    // The 1px-high bars are a row's second line.
    assert.equal(superhuman.querySelectorAll('rect[height="1"]').length, 0, 'rows are one line');
    const listFirst = preview('list');
    assert.ok(listFirst, 'List first keeps its card');
    assert.equal(listFirst.querySelectorAll('circle').length, 0, 'List first draws no rail dots');
    assert.equal(topStrip(listFirst).length, 0, 'List first has no tab strip');
    assert.ok(listFirst.querySelectorAll('rect[height="1"]').length > 0, 'List first rows keep their sub-line');
    assert.notEqual(superhuman.innerHTML, listFirst.innerHTML);
  });
});

describe('account form: automatic Cc and Bcc (#491)', () => {
  const sent = [];
  let reply; // what the stubbed PUT /accounts/:id does with each request
  let root;

  before(() => {
    api.admin.getSettings = async () => ({ settings: {} });
    api.getUnreadCounts = async () => ({});
    api.updateAccount = async (id, updates) => { sent.push({ id, updates }); return reply(updates); };
  });
  afterEach(() => React.act(async () => root.unmount()));

  const click = (el) => React.act(async () => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
  const field = (placeholder) => {
    const input = document.querySelector(`input[placeholder="${placeholder}"]`);
    assert.ok(input, `the form has a ${placeholder} field`);
    return input;
  };
  async function type(input, text) {
    const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    await React.act(async () => {
      setValue.call(input, text);
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
  }
  const save = () => click([...document.querySelectorAll('button')].find(b => b.textContent === 'admin.accounts.saveChanges'));

  // Settings > Accounts > Edit, for an account that already has both lists saved.
  async function openEdit() {
    sent.length = 0;
    useStore.setState({ user: { id: 'u1' }, accounts: [ACCOUNT], adminTab: 'accounts' });
    root = createRoot(document.getElementById('root'));
    await React.act(async () => { root.render(React.createElement(AdminPanel)); });
    await click(document.querySelector('button[title="common.edit"]'));
  }

  test('Save sends the edited list parsed and the untouched list as saved', async () => {
    reply = (updates) => ({ ...ACCOUNT, ...updates });
    await openEdit();
    assert.equal(field('compose.ccPh').value, 'boss@example.invalid', 'the saved Cc list is shown');
    assert.equal(field('compose.bccPh').value, 'me@example.invalid', 'the saved Bcc list is shown');

    await type(field('compose.bccPh'), 'me@example.invalid; archive@example.invalid,');
    await save();

    assert.equal(sent.length, 1);
    assert.equal(sent[0].id, 'acct');
    assert.deepEqual(sent[0].updates.auto_cc_addresses, ['boss@example.invalid']);
    assert.deepEqual(sent[0].updates.auto_bcc_addresses, ['me@example.invalid', 'archive@example.invalid']);
  });

  test('an emptied field stays empty and Save clears that list', async () => {
    reply = (updates) => ({ ...ACCOUNT, ...updates });
    await openEdit();
    await type(field('compose.ccPh'), '');
    assert.equal(field('compose.ccPh').value, '', 'the field does not fall back to the saved list');

    await save();

    assert.deepEqual(sent[0].updates.auto_cc_addresses, []);
    assert.deepEqual(sent[0].updates.auto_bcc_addresses, ['me@example.invalid']);
  });

  test('a typed Cc list is saved parsed, and an emptied Bcc field stays empty and clears that list', async () => {
    reply = (updates) => ({ ...ACCOUNT, ...updates });
    await openEdit();
    await type(field('compose.ccPh'), 'boss@example.invalid, cfo@example.invalid');
    await type(field('compose.bccPh'), '');
    assert.equal(field('compose.bccPh').value, '', 'the field does not fall back to the saved list');

    await save();

    assert.deepEqual(sent[0].updates.auto_cc_addresses, ['boss@example.invalid', 'cfo@example.invalid']);
    assert.deepEqual(sent[0].updates.auto_bcc_addresses, []);
  });

  test('a list the server rejects shows its error, and the typed text stays', async () => {
    const error = 'Automatic Bcc: "me" is not a single email address (use name@example.com)';
    reply = () => { throw new Error(error); };
    await openEdit();
    await type(field('compose.bccPh'), 'me');
    await save();

    assert.equal(sent.length, 1);
    assert.ok(document.body.textContent.includes(error), 'the server error is shown in the form');
    assert.equal(field('compose.bccPh').value, 'me');
  });
});

// #624: the icon picker changed the form, but Save left icon out of the update, so the server kept
// the old value and the color dot came back.
describe('account form: icon (#376, #624)', () => {
  const sent = [];
  let root;

  before(() => {
    api.admin.getSettings = async () => ({ settings: {} });
    api.getUnreadCounts = async () => ({});
    api.updateAccount = async (id, updates) => { sent.push({ id, updates }); return { ...ACCOUNT, ...updates }; };
  });
  afterEach(() => React.act(async () => root.unmount()));

  const click = (el) => React.act(async () => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
  const button = (text) => [...document.querySelectorAll('button')].find(b => b.textContent === text);

  async function openEdit(account) {
    sent.length = 0;
    useStore.setState({ user: { id: 'u1' }, accounts: [account], adminTab: 'accounts' });
    root = createRoot(document.getElementById('root'));
    await React.act(async () => { root.render(React.createElement(AdminPanel)); });
    await click(document.querySelector('button[title="common.edit"]'));
  }

  test('a picked icon is sent on Save and lands in the store', async () => {
    await openEdit({ ...ACCOUNT, icon: null });
    await click(button('🔒'));
    await click(button('admin.accounts.saveChanges'));

    assert.equal(sent.length, 1);
    assert.equal(sent[0].updates.icon, '🔒');
    assert.equal(useStore.getState().accounts[0].icon, '🔒');
  });

  test('choosing the color dot sends null, which clears a saved icon', async () => {
    await openEdit({ ...ACCOUNT, icon: '💼' });
    await click(document.querySelector('button[aria-label="admin.accounts.iconNone"]'));
    await click(button('admin.accounts.saveChanges'));

    assert.ok('icon' in sent[0].updates, 'icon is part of the update');
    assert.equal(sent[0].updates.icon, null);
  });

  test('an unrelated edit keeps the saved icon', async () => {
    await openEdit({ ...ACCOUNT, icon: '💼' });
    await click(button('admin.accounts.saveChanges'));

    assert.equal(sent[0].updates.icon, '💼');
  });
});

test('Appearance applies and persists the selected layout through the shared setting', async (t) => {
  const saveOnExit = t.mock.method(api, 'savePreferencesOnExit', () => true);
  useStore.setState({ user: { id: 'u1' }, adminTab: 'appearance', layout: 'comfortable' });
  localStorage.setItem('mailflow_list_width', '512');
  const root = createRoot(document.getElementById('root'));
  const findButton = (label) => [...document.querySelectorAll('button')].find(b => b.textContent.includes(label));
  const click = (button) => React.act(async () => button.click());

  try {
    await React.act(async () => root.render(React.createElement(AdminPanel)));
    await click(findButton('admin.appearance.layout'));
    const rootElement = document.documentElement;
    const list = findButton('messageList.layouts.list.label');
    assert.equal(list.getAttribute('aria-pressed'), 'false');
    await click(list);
    assert.equal(list.getAttribute('aria-pressed'), 'true');
    assert.equal(useStore.getState().layout, 'list');
    assert.equal(localStorage.getItem('mailflow_layout'), 'list');
    assert.equal(localStorage.getItem('mailflow_list_width'), null);
    assert.equal(rootElement.getAttribute('data-mailflow-layout'), 'list');
    assert.equal(rootElement.style.getPropertyValue('--layout-row-py'), '13px');
    window.dispatchEvent(new window.Event('pagehide'));
    assert.deepEqual(saveOnExit.mock.calls.map(({ arguments: args }) => args), [[{ layout: 'list' }]]);
  } finally {
    window.dispatchEvent(new window.Event('pagehide'));
    await React.act(async () => root.unmount());
  }
});
