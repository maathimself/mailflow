import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { JSDOM } from 'jsdom';
import { transform } from 'sucrase';

registerHooks({ load(url, context, nextLoad) {
  if (url.endsWith('react-i18next/dist/es/index.js') || url.endsWith('/react-i18next')) {
    return { format: 'module', shortCircuit: true, source: [
      'export const useTranslation = () => ({ t: (k, o) => k === "commandPalette.labelPicker.copyTo" ? `Translated to ${o.folder}` : k === "commandPalette.labelPicker.placeholder" ? "Translated picker" : k === "commandPalette.labelPicker.error" ? "Translated error" : o?.defaultValue ?? k, i18n: { language: "en", changeLanguage() {} } });',
      'export const initReactI18next = { type: "3rdParty", init() {} };',
      'export const Trans = ({ children }) => children ?? null;',
      'export const I18nextProvider = ({ children }) => children ?? null;',
      'export default { useTranslation, initReactI18next };',
    ].join('\n') };
  }
  if (url.endsWith('.json')) {
    return { format: 'module', source: `export default ${readFileSync(new URL(url), 'utf8')}`, shortCircuit: true };
  }
  if (url.endsWith('.jsx')) {
    const code = readFileSync(new URL(url), 'utf8');
    return { format: 'module', source: transform(code, { transforms: ['jsx'], jsxRuntime: 'automatic', filePath: url }).code, shortCircuit: true };
  }
  return nextLoad(url, context);
} });

const dom = new JSDOM('<div id="root"></div>', { url: 'https://mail.example.invalid' });
Object.assign(globalThis, {
  window: dom.window, document: dom.window.document, localStorage: dom.window.localStorage,
  CustomEvent: dom.window.CustomEvent, IS_REACT_ACT_ENVIRONMENT: true,
});
dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
dom.window.Element.prototype.scrollIntoView = () => {};

const React = await import('react');
const { createRoot } = await import('react-dom/client');
const { useStore } = await import('../store/index.js');
const { api } = await import('../utils/api.js');
const CommandPalette = (await import('./CommandPalette.jsx')).default;
const { shortcutBus } = await import('../utils/shortcutBus.js');
const { canHandleMainReaderCommand } = await import('../utils/shortcutApplicability.js');

test('Superhuman reader commands follow the open reader or the window on top', async () => {
  const root = createRoot(document.getElementById('root'));
  const calls = [];
  const archive = () => calls.push('archive');
  shortcutBus.on('readerArchive', archive);
  const row = { id: 'fictional-message', account_id: 'acct', folder: 'INBOX', subject: 'Fixture' };
  const shown = () => document.body.textContent.includes('message.archive');
  try {
    useStore.setState({ layout: 'superhuman', messages: [row], selectedMessageId: null, messageWindows: [], notifications: [] });
    await React.act(async () => root.render(React.createElement(CommandPalette, { open: true, onClose() {} })));
    assert.equal(shown(), false);
    await React.act(async () => useStore.setState({ messageWindows: [{ winId: 'w', messageId: row.id, z: 1 }] }));
    assert.equal(shown(), true, 'a reader in a window on top is a target');
    await React.act(async () => useStore.setState({ messageWindows: [], selectedMessageId: row.id }));
    const action = [...document.querySelectorAll('div')].find(el => el.style.cursor === 'pointer' && el.textContent === 'message.archive');
    assert.ok(action);
    await React.act(async () => action.click());
    assert.deepEqual(calls, ['archive']);
  } finally {
    shortcutBus.off('readerArchive', archive);
    await React.act(async () => root.unmount());
    useStore.setState({ layout: 'comfortable', messages: [], selectedMessageId: null, messageWindows: [] });
  }
});

test('a palette command reaches only the reader that was on top when it was chosen', async () => {
  const root = createRoot(document.getElementById('root'));
  const seen = [];
  const floating = () => { seen.push('window'); useStore.getState().closeMessageWindow('w'); };
  const main = () => seen.push(canHandleMainReaderCommand(useStore.getState()) ? 'main' : 'skipped');
  shortcutBus.on('readerArchive', floating);
  shortcutBus.on('readerArchive', main);
  const row = { id: 'fictional-message', account_id: 'acct', folder: 'INBOX', subject: 'Fixture' };
  try {
    useStore.setState({ layout: 'superhuman', messages: [row], selectedMessageId: row.id, messageWindows: [{ winId: 'w', messageId: row.id, z: 1 }], notifications: [] });
    await React.act(async () => root.render(React.createElement(CommandPalette, { open: true, onClose() {} })));
    const action = [...document.querySelectorAll('div')].find(el => el.style.cursor === 'pointer' && el.textContent === 'message.archive');
    await React.act(async () => action.click());
    assert.deepEqual(seen, ['window', 'skipped']);
  } finally {
    shortcutBus.off('readerArchive', floating);
    shortcutBus.off('readerArchive', main);
    await React.act(async () => root.unmount());
    useStore.setState({ layout: 'comfortable', messages: [], selectedMessageId: null, messageWindows: [] });
  }
});

test('repeated label choice activation copies only once while the request is pending', async () => {
  const originalCopy = api.copyMessage;
  const originalAddNotification = useStore.getState().addNotification;
  const root = createRoot(document.getElementById('root'));
  const calls = [];
  const notifications = [];
  let release;
  api.copyMessage = (...args) => {
    calls.push(args);
    return new Promise(resolve => { release = resolve; });
  };
  useStore.setState({
    accounts: [{ id: 'a', enabled: true }],
    folders: { a: [{ path: 'Projects', name: 'Projects' }] },
    addNotification: notification => notifications.push(notification),
  });
  let closes = 0;
  try {
    await React.act(async () => {
      root.render(React.createElement(CommandPalette, {
        open: true, onClose: () => { closes++; },
        labelPickerMessage: { id: 'm', account_id: 'a', folder: 'INBOX' },
      }));
    });
    assert.equal(document.querySelector('input').placeholder, 'Translated picker');
    const choice = [...document.querySelectorAll('div')]
      .find(el => el.style.cursor === 'pointer' && el.textContent.includes('Translated to Projects'));
    assert.ok(choice);
    await React.act(async () => { choice.click(); choice.click(); });
    assert.deepEqual(calls, [['m', 'Projects']]);
    assert.equal(closes, 0);
    await React.act(async () => { release({ copied: true }); });
    assert.equal(closes, 1);
    api.copyMessage = async () => { throw new Error('Copy failed'); };
    await React.act(async () => { choice.click(); });
    assert.deepEqual(notifications, [{ title: 'Translated error', body: 'Copy failed' }]);
  } finally {
    await React.act(async () => root.unmount());
    api.copyMessage = originalCopy;
    useStore.setState({ addNotification: originalAddNotification });
    dom.window.close();
  }
});
