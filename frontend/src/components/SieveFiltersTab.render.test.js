// Render test for Settings → Rules → Server filters (#374): the script list, activation, rename,
// delete, the editor (check, save, save with warnings, a refused script, discard), and the
// unavailable states with their connection settings.
//
// Same loader hooks as BackupSettings.render.test.js: node --test cannot parse JSX, and
// react-i18next is stubbed (with the interpolation values appended).

import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { JSDOM } from 'jsdom';
import { transform } from 'sucrase';

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('react-i18next/dist/es/index.js') || url.endsWith('/react-i18next')) {
      return { format: 'module', shortCircuit: true, source: [
        'export const useTranslation = () => ({ t: (k, o) => (o ? k + " " + JSON.stringify(o) : k), i18n: { language: "en", changeLanguage: () => {} } });',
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
    const path = url.split('?')[0];
    if (path.endsWith('.jsx')) {
      const out = transform(readFileSync(new URL(path), 'utf8'), { transforms: ['jsx'], jsxRuntime: 'automatic', filePath: path });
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
globalThis.requestAnimationFrame ??= cb => setTimeout(() => cb(Date.now()), 0);
globalThis.cancelAnimationFrame ??= id => clearTimeout(id);
globalThis.__VITE_ENV__ = { MODE: 'test', DEV: false, PROD: true };

const ACC = '11111111-2222-4333-8444-555555555555';
const ACC2 = '66666666-7777-4888-9999-000000000000';
const CALLS = [];
let server; // { available, scripts, contents, reason, ... }
let handlers; // per-path overrides: (method, path, body) => Response | undefined
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const settings = (extra = {}) => ({ host: null, port: null, defaultHost: 'imap.example.org', defaultPort: 4190, ...extra });
globalThis.fetch = async (url, init = {}) => {
  const path = String(url).replace(/^.*\/api/, '');
  const method = init.method || 'GET';
  const body = init.body ? JSON.parse(init.body) : undefined;
  CALLS.push({ path, method, body });
  const override = await handlers?.(method, path, body);
  if (override) return override;
  const list = () => server.scripts.map(s => ({ ...s }));
  const m = path.match(/^\/sieve\/([^/?]+)(\/[^?]*)?(?:\?(.*))?$/);
  if (!m) throw new Error('unexpected fetch ' + method + ' ' + path);
  const sub = m[2] || '';
  const q = new URLSearchParams(m[3] || '');
  if (method === 'GET' && sub === '') {
    if (!server.available) return json({ available: false, reason: server.reason, message: 'server says ' + server.reason, detail: server.detail || '', settings: settings(server.settings) });
    return json({ available: true, scripts: list(), capabilities: { implementation: 'Dovecot Pigeonhole', extensions: ['fileinto'], version: '1.0' }, settings: settings(server.settings) });
  }
  if (method === 'GET' && sub === '/script') return json({ name: q.get('name'), content: server.contents[q.get('name')] });
  if (method === 'PUT' && sub === '/settings') { server.settings = { host: body.host || null, port: body.port ? Number(body.port) : null }; return json({ settings: settings(server.settings) }); }
  if (method === 'POST' && sub === '/check') return json(server.check(body.content));
  if (method === 'PUT' && sub === '/script') {
    const res = server.put(body);
    if (!res.ok) return json({ ok: false, message: res.message, error: res.message }, 422);
    if (!server.scripts.some(s => s.name === body.name)) server.scripts.push({ name: body.name, active: false });
    server.contents[body.name] = body.content;
    if (body.activate && !res.activateError) server.scripts.forEach(s => { s.active = s.name === body.name; });
    if (res.hold) await res.hold;
    return json({ ok: true, warnings: res.warnings || '', activateError: res.activateError || '', scripts: list() });
  }
  if (method === 'POST' && sub === '/active') { server.scripts.forEach(s => { s.active = s.name === body.name; }); return json({ scripts: list() }); }
  if (method === 'POST' && sub === '/rename') { server.scripts.find(s => s.name === body.from).name = body.to; return json({ scripts: list() }); }
  if (method === 'DELETE' && sub === '/script') { server.scripts = server.scripts.filter(s => s.name !== q.get('name')); return json({ scripts: list() }); }
  throw new Error('unexpected fetch ' + method + ' ' + path);
};

const { default: React } = await import('react');
const { createRoot } = await import('react-dom/client');
const { act } = await import('react');
const { useStore } = await import('../store/index.js');
const { default: SieveFiltersTab } = await import('./SieveFiltersTab.jsx');

const host = document.getElementById('root');
let root;
const flush = () => act(async () => { await new Promise(r => setTimeout(r, 0)); });
const until = async (check, what) => {
  for (let i = 0; i < 60; i++) { if (check()) return; await flush(); }
  assert.fail(`timed out waiting for ${what}; page shows: ${host.textContent}`);
};
const buttons = (scope = host) => [...scope.querySelectorAll('button')];
const buttonByText = (text, scope = host) => buttons(scope).find(b => b.textContent === text);
const click = el => act(async () => { el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
const rows = () => [...host.querySelectorAll('[data-testid="sieve-script"]')];
const rowFor = name => rows().find(r => r.textContent.startsWith(name));
const dialog = () => document.querySelector('[role="dialog"]');
const setValue = async (el, value) => {
  const proto = el.tagName === 'TEXTAREA' ? dom.window.HTMLTextAreaElement.prototype : el.tagName === 'SELECT' ? dom.window.HTMLSelectElement.prototype : dom.window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
  await act(async () => { el.dispatchEvent(new dom.window.Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true })); });
};
const statusText = () => [...host.querySelectorAll('[role="status"]')].map(e => e.textContent).join(' | ');
async function mount() {
  root = createRoot(host);
  await act(async () => { root.render(React.createElement(SieveFiltersTab)); });
  await flush();
}

beforeEach(async () => {
  if (root) await act(async () => { root.unmount(); });
  CALLS.length = 0;
  handlers = null;
  useStore.setState({ accounts: [
    { id: ACC, email_address: 'me@example.org', name: 'Me' },
    { id: ACC2, email_address: 'other@example.org', name: '' },
  ] });
  server = {
    available: true,
    scripts: [{ name: 'main', active: true }, { name: 'old', active: false }],
    contents: { main: 'require ["fileinto"];\nkeep;\n', old: 'keep;\n' },
    check: () => ({ ok: true, message: '', warnings: '' }),
    put: () => ({ ok: true }),
  };
});

describe('SieveFiltersTab', () => {
  test('lists the scripts with the active one marked, and the active one cannot be deleted', async () => {
    await mount();
    await until(() => rows().length === 2, 'the script list');
    assert.ok(rowFor('main').textContent.includes('sieve.active'));
    assert.ok(!rowFor('old').textContent.includes('sieve.active'));
    assert.equal(buttonByText('common.delete', rowFor('main')).disabled, true);
    assert.equal(buttonByText('common.delete', rowFor('main')).title, 'sieve.deleteActiveHint');
    assert.equal(buttonByText('common.delete', rowFor('old')).disabled, false);
    assert.ok(host.textContent.includes('sieve.server {"name":"Dovecot Pigeonhole"}'));
    assert.equal(CALLS[0].path, `/sieve/${ACC}`);
  });

  test('activate and deactivate update the list from the server answer', async () => {
    await mount();
    await until(() => rows().length === 2, 'the script list');
    await click(buttonByText('sieve.activate', rowFor('old')));
    await until(() => rowFor('old').textContent.includes('sieve.active'), 'old to become active');
    assert.deepEqual(CALLS.at(-1), { path: `/sieve/${ACC}/active`, method: 'POST', body: { name: 'old' } });
    assert.ok(!rowFor('main').textContent.includes('sieve.active'));
    await click(buttonByText('sieve.deactivate', rowFor('old')));
    await until(() => !rows().some(r => r.textContent.includes('sieve.active')), 'no active script');
    assert.deepEqual(CALLS.at(-1).body, { name: null });
  });

  test('rename sends from and to; a name already in use is refused before asking the server', async () => {
    await mount();
    await until(() => rows().length === 2, 'the script list');
    await click(buttonByText('sieve.rename', rowFor('old')));
    const input = host.querySelector('[data-testid="sieve-script"] input');
    await setValue(input, 'main');
    await act(async () => { input.form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })); });
    await until(() => statusText().includes('sieve.nameTaken'), 'the name-taken message');
    assert.ok(!CALLS.some(c => c.path.endsWith('/rename')));
    await setValue(input, 'archive');
    await act(async () => { input.form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })); });
    await until(() => rowFor('archive'), 'the renamed script');
    assert.deepEqual(CALLS.at(-1), { path: `/sieve/${ACC}/rename`, method: 'POST', body: { from: 'old', to: 'archive' } });
  });

  test('delete asks first and removes the script', async () => {
    await mount();
    await until(() => rows().length === 2, 'the script list');
    await click(buttonByText('common.delete', rowFor('old')));
    assert.ok(dialog(), 'a confirm dialog');
    assert.equal(dialog().getAttribute('aria-label'), 'sieve.deleteTitle {"name":"old"}');
    await click(buttonByText('common.delete', dialog()));
    await until(() => rows().length === 1, 'the script to go');
    assert.deepEqual(CALLS.at(-1), { path: `/sieve/${ACC}/script?name=old`, method: 'DELETE', body: undefined });
    assert.equal(dialog(), null);
  });

  test('the editor loads the script, checks it, saves it, and returns to the list', async () => {
    await mount();
    await until(() => rows().length === 2, 'the script list');
    await click(buttonByText('common.edit', rowFor('main')));
    await until(() => host.querySelector('textarea'), 'the editor');
    const area = host.querySelector('textarea');
    assert.equal(area.value, server.contents.main);
    assert.equal(area.getAttribute('spellcheck'), 'false');
    assert.equal(buttonByText('sieve.saveActivate'), undefined, 'the active script has no save-and-activate');

    server.check = () => ({ ok: false, message: 'line 2: unknown command "kep"', warnings: '' });
    await setValue(area, 'kep;\n');
    await click(buttonByText('sieve.check'));
    await until(() => statusText().includes('unknown command'), 'the check error');
    assert.ok(statusText().includes('sieve.serverError'));
    assert.deepEqual(CALLS.at(-1).body, { content: 'kep;\n' });

    server.check = () => ({ ok: true, message: '', warnings: '' });
    await setValue(area, 'keep;\n');
    await click(buttonByText('sieve.check'));
    await until(() => statusText().includes('sieve.checkOk'), 'the check ok');

    await click(buttonByText('common.save'));
    await until(() => !host.querySelector('textarea'), 'the list again');
    assert.deepEqual(CALLS.find(c => c.method === 'PUT').body, { name: 'main', content: 'keep;\n', activate: false });
    assert.ok(statusText().includes('sieve.saved {"name":"main"}'));
  });

  test('a server without CHECKSCRIPT says so instead of claiming the script is fine', async () => {
    await mount();
    await until(() => rows().length === 2, 'the script list');
    server.check = () => ({ ok: null, message: 'no check', warnings: '' });
    await click(buttonByText('common.edit', rowFor('old')));
    await until(() => host.querySelector('textarea'), 'the editor');
    await click(buttonByText('sieve.check'));
    await until(() => statusText().includes('sieve.checkUnsupported'), 'the unsupported note');
  });

  test('a script the server refuses stays in the editor with the server error', async () => {
    await mount();
    await until(() => rows().length === 2, 'the script list');
    server.put = () => ({ ok: false, message: 'line 1: error: unknown command "bad".' });
    await click(buttonByText('common.edit', rowFor('old')));
    await until(() => host.querySelector('textarea'), 'the editor');
    await setValue(host.querySelector('textarea'), 'bad;\n');
    await click(buttonByText('common.save'));
    await until(() => statusText().includes('unknown command "bad"'), 'the refusal');
    assert.ok(host.querySelector('textarea'), 'still editing');
    assert.equal(host.querySelector('textarea').value, 'bad;\n');
    assert.equal(server.contents.old, 'keep;\n');
  });

  test('saving with warnings stays in the editor and shows them', async () => {
    await mount();
    await until(() => rows().length === 2, 'the script list');
    server.put = () => ({ ok: true, warnings: 'line 3: warning: deprecated' });
    await click(buttonByText('common.edit', rowFor('old')));
    await until(() => host.querySelector('textarea'), 'the editor');
    await setValue(host.querySelector('textarea'), 'keep;\nkeep;\n');
    await click(buttonByText('common.save'));
    await until(() => statusText().includes('deprecated'), 'the warnings');
    assert.ok(statusText().includes('sieve.savedWithWarnings'));
    assert.ok(host.querySelector('textarea'), 'still editing');
    await click(buttonByText('common.back'));
    await until(() => rows().length === 2, 'the list (nothing left unsaved)');
  });

  test('a new script needs a free name, and save and activate makes it the active one', async () => {
    await mount();
    await until(() => rows().length === 2, 'the script list');
    await click(buttonByText('sieve.newScript'));
    await until(() => host.querySelector('textarea'), 'the editor');
    assert.ok(host.querySelector('textarea').value.startsWith('require ["fileinto"];'));
    assert.equal(buttonByText('common.save').disabled, true, 'no name yet');
    const name = host.querySelector('[data-testid="sieve-editor"] input');
    await setValue(name, 'main');
    assert.ok(host.textContent.includes('sieve.nameTaken'));
    assert.equal(buttonByText('sieve.saveActivate').disabled, true);
    await setValue(name, ' vacation ');
    await click(buttonByText('sieve.saveActivate'));
    await until(() => rowFor('vacation'), 'the new script');
    assert.deepEqual(CALLS.find(c => c.method === 'PUT').body.name, 'vacation');
    assert.equal(CALLS.find(c => c.method === 'PUT').body.activate, true);
    assert.ok(rowFor('vacation').textContent.includes('sieve.active'));
  });

  test('cancel with unsaved edits asks before discarding', async () => {
    await mount();
    await until(() => rows().length === 2, 'the script list');
    await click(buttonByText('common.edit', rowFor('old')));
    await until(() => host.querySelector('textarea'), 'the editor');
    await setValue(host.querySelector('textarea'), 'stop;\n');
    await click(buttonByText('common.cancel'));
    assert.equal(dialog().getAttribute('aria-label'), 'sieve.discardTitle');
    await click(buttonByText('common.cancel', dialog()));
    assert.equal(host.querySelector('textarea').value, 'stop;\n', 'kept editing');
    await click(buttonByText('common.cancel', host.querySelector('[data-testid="sieve-editor"]')));
    await click(buttonByText('sieve.discard', dialog()));
    await until(() => rows().length === 2, 'the list');
    assert.ok(!CALLS.some(c => c.method === 'PUT'));
  });

  test('an OAuth account explains why, with nothing to retry or configure', async () => {
    server.available = false;
    server.reason = 'oauth';
    await mount();
    await until(() => host.querySelector('[data-testid="sieve-unavailable"]'), 'the unavailable note');
    assert.ok(host.textContent.includes('sieve.reason.oauth'));
    assert.equal(buttonByText('common.retry'), undefined);
    assert.equal(host.querySelector('[data-testid="sieve-connection"]'), null);
  });

  test('an unreachable server can be pointed elsewhere, which reloads the list', async () => {
    server.available = false;
    server.reason = 'connect';
    server.detail = 'connect ECONNREFUSED';
    await mount();
    await until(() => host.querySelector('[data-testid="sieve-connection"]'), 'the connection settings');
    assert.ok(host.textContent.includes('sieve.reason.connect'));
    assert.ok(host.textContent.includes('connect ECONNREFUSED'));
    const [hostInput, portInput] = host.querySelectorAll('[data-testid="sieve-connection"] input');
    assert.equal(hostInput.placeholder, 'imap.example.org');
    assert.equal(portInput.placeholder, '4190');
    await setValue(hostInput, 'sieve.example.org');
    await setValue(portInput, '41a90');
    assert.equal(portInput.value, '4190', 'digits only');
    server.available = true;
    // Another server takes the mailbox password again; without it the form does not submit.
    const puts = () => CALLS.filter(c => c.method === 'PUT');
    const password = () => host.querySelector('[data-testid="sieve-connection"] input[type="password"]');
    await click(buttonByText('sieve.saveConnection'));
    assert.equal(puts().length, 0);
    await setValue(password(), 'mine');
    await click(buttonByText('sieve.saveConnection'));
    await until(() => rows().length === 2, 'the list after the change');
    assert.deepEqual(CALLS.find(c => c.method === 'PUT').body, { host: 'sieve.example.org', port: '4190', password: 'mine' });
  });

  test('a connection error from the settings route is shown and nothing reloads', async () => {
    server.available = false;
    server.reason = 'connect';
    handlers = (method, path) => (method === 'PUT' && path.endsWith('/settings') ? json({ error: 'Sieve: This host is not allowed.' }, 400) : undefined);
    await mount();
    await until(() => host.querySelector('[data-testid="sieve-connection"]'), 'the connection settings');
    await setValue(host.querySelector('[data-testid="sieve-connection"] input'), '10.0.0.1');
    await setValue(host.querySelector('[data-testid="sieve-connection"] input[type="password"]'), 'mine');
    const before = CALLS.filter(c => c.method === 'GET').length;
    await click(buttonByText('sieve.saveConnection'));
    await until(() => statusText().includes('This host is not allowed'), 'the error');
    assert.equal(CALLS.filter(c => c.method === 'GET').length, before);
  });

  test('switching accounts loads that account', async () => {
    await mount();
    await until(() => rows().length === 2, 'the script list');
    server.scripts = [];
    await setValue(host.querySelector('select'), ACC2);
    await until(() => host.textContent.includes('sieve.none'), 'the empty list');
    assert.equal(CALLS.at(-1).path, `/sieve/${ACC2}`);
  });

  test('a new script saved with warnings stays open with them, and is not fetched again', async () => {
    await mount();
    await until(() => rows().length === 2, 'the script list');
    server.put = () => ({ ok: true, warnings: 'line 1: warning: odd' });
    await click(buttonByText('sieve.newScript'));
    await until(() => host.querySelector('textarea'), 'the editor');
    await setValue(host.querySelector('[data-testid="sieve-editor"] input'), 'fresh');
    await click(buttonByText('common.save'));
    await until(() => statusText().includes('line 1: warning: odd'), 'the warnings');
    await flush();
    assert.ok(statusText().includes('sieve.savedWithWarnings'), 'the warnings are still shown');
    assert.ok(!CALLS.some(c => c.path.includes('/script?name=fresh')), 'no refetch of what is on screen');
    assert.equal(host.querySelector('[data-testid="sieve-editor"] input'), null, 'now an existing script: no name field');
    await click(buttonByText('common.back'));
    await until(() => rowFor('fresh'), 'the list with the new script');
  });

  test('saved but not activated says so and stays in the editor', async () => {
    await mount();
    await until(() => rows().length === 2, 'the script list');
    server.put = () => ({ ok: true, activateError: 'Quota exceeded' });
    await click(buttonByText('common.edit', rowFor('old')));
    await until(() => host.querySelector('textarea'), 'the editor');
    await click(buttonByText('sieve.saveActivate'));
    await until(() => statusText().includes('Quota exceeded'), 'the activation error');
    assert.ok(statusText().includes('sieve.savedNotActivated'));
    assert.ok(host.querySelector('textarea'), 'still editing');
  });

  test('the script cannot be changed while it is being saved', async () => {
    await mount();
    await until(() => rows().length === 2, 'the script list');
    let release;
    server.put = () => ({ ok: true, hold: new Promise(r => { release = r; }) });
    await click(buttonByText('common.edit', rowFor('old')));
    await until(() => host.querySelector('textarea'), 'the editor');
    await click(buttonByText('common.save'));
    assert.equal(host.querySelector('textarea').readOnly, true);
    release();
    await until(() => !host.querySelector('textarea'), 'the list again');
  });

  test('the account cannot change while an action or a delete confirm is pending', async () => {
    await mount();
    await until(() => rows().length === 2, 'the script list');
    await click(buttonByText('common.delete', rowFor('old')));
    assert.equal(host.querySelector('select').disabled, true, 'locked while the confirm is open');
    await click(buttonByText('common.cancel', dialog()));
    assert.equal(host.querySelector('select').disabled, false);
    let release;
    handlers = (method, path) => (path.endsWith('/active') ? new Promise(r => { release = r; }).then(() => undefined) : undefined);
    act(() => { buttonByText('sieve.activate', rowFor('old')).dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
    await flush();
    assert.equal(host.querySelector('select').disabled, true, 'locked while activating');
    handlers = null;
    release();
    await until(() => !host.querySelector('select').disabled, 'the action to finish');
    assert.ok(rowFor('old').textContent.includes('sieve.active'));
  });

  test('a failed action shows the error and reloads what the server has now', async () => {
    await mount();
    await until(() => rows().length === 2, 'the script list');
    handlers = (method, path) => {
      if (path.endsWith('/rename')) {
        server.scripts.push({ name: 'leftover', active: false });
        return json({ error: 'Permission denied' }, 409);
      }
      return undefined;
    };
    await click(buttonByText('sieve.rename', rowFor('old')));
    const input = host.querySelector('[data-testid="sieve-script"] input');
    await setValue(input, 'renamed');
    await act(async () => { input.form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })); });
    await until(() => statusText().includes('Permission denied'), 'the error');
    await until(() => rowFor('leftover'), 'the reloaded list');
  });
});
