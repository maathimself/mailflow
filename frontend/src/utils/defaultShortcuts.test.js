// Run with: node --test src/utils/defaultShortcuts.test.js
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

// defaultShortcuts.js reads navigator.platform once, when it loads, and Node 22 has a global
// navigator: on a Mac it says MacIntel, Ctrl resolved as Cmd, and five tests failed there only
// (#783). So the platform is set before the module is loaded, Linux for these tests; the Mac
// binding gets its own copy of the module below.
const setPlatform = platform => Object.defineProperty(globalThis, 'navigator', { value: { platform }, configurable: true, writable: true });
const realNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
setPlatform('Linux x86_64');
const { buildKeyMap, buildModKeyMap, getShortcutConflicts, resolveShortcutAction, shortcutBindingFromEvent } = await import('./defaultShortcuts.js');
setPlatform('MacIntel');
const mac = await import('./defaultShortcuts.js?platform=mac');
if (realNavigator) Object.defineProperty(globalThis, 'navigator', realNavigator); else delete globalThis.navigator;

const keyEvent = (key, modifiers = {}) => ({ key, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...modifiers });

describe('general shortcut resolution', () => {
  it('registers message and mailbox actions without default collisions', (t) => {
    const warn = t.mock.method(console, 'warn', () => {});
    const plain = buildKeyMap();
    const modified = buildModKeyMap();
    for (const [key, action] of Object.entries({ u: 'markUnread', i: 'loadRemoteImages', f: 'forward', '?': 'showHelp', '#': 'delete', '!': 'markSpam' })) assert.equal(plain[key], action);
    for (const [key, action] of Object.entries({ 'shift+u': 'unsubscribe', enter: 'replyAllFromSelection', '\\': 'toggleLeftSidebar', l: 'openLabelPicker' })) assert.equal(modified[key], action);
    for (let n = 1; n <= 9; n++) assert.equal(modified[String(n)], `goVisibleMailbox${n}`);
    assert.equal(warn.mock.callCount(), 0);
  });

  it('matches exact modifiers and shifted punctuation', () => {
    assert.equal(resolveShortcutAction(keyEvent('U', { ctrlKey: true, shiftKey: true })), 'unsubscribe');
    assert.equal(resolveShortcutAction(keyEvent('Enter', { ctrlKey: true })), 'replyAllFromSelection');
    assert.equal(resolveShortcutAction(keyEvent('\\', { ctrlKey: true })), 'toggleLeftSidebar');
    assert.equal(resolveShortcutAction(keyEvent('?', { shiftKey: true })), 'showHelp');
    assert.equal(resolveShortcutAction(keyEvent('#', { shiftKey: true })), 'delete');
    // #793: ! as typed with Shift (US) and without (AZERTY), and recorded as '!' in Settings.
    assert.equal(resolveShortcutAction(keyEvent('!', { shiftKey: true })), 'markSpam');
    assert.equal(resolveShortcutAction(keyEvent('!')), 'markSpam');
    assert.equal(shortcutBindingFromEvent(keyEvent('!', { shiftKey: true })), '!');
    assert.equal(resolveShortcutAction(keyEvent('1', { shiftKey: true })), null);
    // #849: Shift+V moves; a plain v stays GTD Reference.
    assert.equal(resolveShortcutAction(keyEvent('V', { shiftKey: true })), 'moveToFolder');
    assert.equal(resolveShortcutAction(keyEvent('v')), 'gtdReference');
    // Shift+D picks a person for the delegation; a plain d stays GTD Delegated.
    assert.equal(resolveShortcutAction(keyEvent('D', { shiftKey: true })), 'gtdDelegateContact');
    assert.equal(resolveShortcutAction(keyEvent('d')), 'gtdDelegated');
    assert.equal(resolveShortcutAction(keyEvent('e', { ctrlKey: true })), null);
    assert.equal(resolveShortcutAction(keyEvent('Enter', { ctrlKey: true, shiftKey: true })), null);
    assert.equal(resolveShortcutAction(keyEvent('r', { shiftKey: true })), null);
    assert.equal(resolveShortcutAction(keyEvent('f', { altKey: true })), null);
    assert.equal(resolveShortcutAction(keyEvent('f', { metaKey: true })), null);
  });

  it('keeps user overrides and deterministic last-writer wins', () => {
    assert.equal(resolveShortcutAction(keyEvent('z'), { forward: 'z' }), 'forward');
    assert.equal(resolveShortcutAction(keyEvent('f'), { forward: 'z' }), null);
    assert.equal(resolveShortcutAction(keyEvent('p', { ctrlKey: true, shiftKey: true }), { forward: 'ctrl+shift+p' }), 'forward');
    assert.equal(resolveShortcutAction(keyEvent('u'), { archive: 'u', delete: 'u' }), 'delete');
  });
});

describe('buildKeyMap', () => {
  it('does not warn when no overrides are given (defaults have no collisions)', (t) => {
    const warn = t.mock.method(console, 'warn', () => {});
    buildKeyMap();
    assert.equal(warn.mock.callCount(), 0);
  });

  it('maps the GTD default keys (t/w/d) with no startup collision', (t) => {
    // buildKeyMap runs at app startup with the merged defaults+overrides; the new
    // GTD keys must not collide with any existing default.
    const warn = t.mock.method(console, 'warn', () => {});
    const map = buildKeyMap();
    assert.equal(warn.mock.callCount(), 0, 'default key set must have no collisions');
    assert.equal(map.t, 'gtdTodo');
    assert.equal(map.w, 'gtdWatch');
    assert.equal(map.d, 'gtdDelegated');
  });

  it('warns and keeps last-writer-wins when an override collides with a default key', (t) => {
    const warn = t.mock.method(console, 'warn', () => {});
    // 'archive' defaults to 'e'; override 'delete' (default '#') to the same key.
    const map = buildKeyMap({ delete: 'e' });
    assert.equal(warn.mock.callCount(), 1);
    const [message] = warn.mock.calls[0].arguments;
    assert.match(message, /"e"/);
    assert.match(message, /"archive"/);
    assert.match(message, /"delete"/);
    assert.equal(map.e, 'delete', 'later action (delete) should win');
  });
});

describe('buildModKeyMap', () => {
  it('does not warn when no overrides are given (defaults have no collisions)', (t) => {
    const warn = t.mock.method(console, 'warn', () => {});
    const map = buildModKeyMap();
    assert.equal(warn.mock.callCount(), 0);
    assert.equal(map.z, 'undoAction');
  });

  it('warns and keeps last-writer-wins when an override collides on a modifier+key', (t) => {
    const warn = t.mock.method(console, 'warn', () => {});
    // 'printMessage' defaults to 'ctrl+p'; override 'toggleStar' (default 's') to the same combo.
    const map = buildModKeyMap({ toggleStar: 'ctrl+p' });
    assert.equal(warn.mock.callCount(), 1);
    const [message] = warn.mock.calls[0].arguments;
    assert.match(message, /"ctrl\+p"/);
    assert.match(message, /"toggleStar"/);
    assert.match(message, /"printMessage"/);
    assert.equal(map.p, 'printMessage', 'later action (printMessage) should win');
  });

  it('binds toggleRightSidebar to ctrl+/ without colliding with the plain "/" search key', (t) => {
    // ctrl+/ (right-sidebar toggle) and bare / (focusSearch) resolve in different maps, so
    // they must coexist with no collision warning.
    const warn = t.mock.method(console, 'warn', () => {});
    const modMap = buildModKeyMap();
    const keyMap = buildKeyMap();
    assert.equal(modMap['/'], 'toggleRightSidebar', 'ctrl+/ resolves to the right-sidebar toggle');
    assert.equal(keyMap['/'], 'focusSearch', 'bare / stays the search key (separate map)');
    assert.equal(warn.mock.callCount(), 0);
  });
});

describe('modifier shortcuts', () => {
  it('binds GTD Done to Shift+E while leaving Firefox Ctrl+Shift+E available', () => {
    assert.equal(resolveShortcutAction({ key: 'E', ctrlKey: true, shiftKey: true }), null);
    assert.equal(resolveShortcutAction({ key: 'e', ctrlKey: true, shiftKey: false }), null);
    assert.equal(resolveShortcutAction({ key: 'E', ctrlKey: false, shiftKey: true }), 'gtdDone');
    assert.equal(resolveShortcutAction(keyEvent('E', { ctrlKey: true, shiftKey: true }), { gtdDone: 'ctrl+shift+e' }), 'gtdDone');
  });

  it('reports the final winner of a full modifier collision before dispatch', (t) => {
    const warn = t.mock.method(console, 'warn', () => {});
    const overrides = { toggleStar: 'ctrl+p' };
    assert.deepEqual(getShortcutConflicts(overrides), [{ key: 'ctrl+p', loser: 'toggleStar', winner: 'printMessage' }]);
    buildKeyMap(overrides);
    assert.equal(warn.mock.callCount(), 1);
    const action = resolveShortcutAction(keyEvent('p', { ctrlKey: true }), overrides);
    assert.equal(action, 'printMessage');
    assert.equal(warn.mock.callCount(), 1);
    assert.match(warn.mock.calls[0].arguments[0], /toggleStar.*printMessage/);
  });

  it('keeps Ctrl+P and Ctrl+Shift+P separate and records the full modifier set', (t) => {
    const warn = t.mock.method(console, 'warn', () => {});
    const overrides = { toggleStar: 'ctrl+shift+p' };
    assert.deepEqual(getShortcutConflicts(overrides), []);
    buildModKeyMap(overrides);
    assert.equal(warn.mock.callCount(), 0);
    assert.equal(resolveShortcutAction(keyEvent('p', { ctrlKey: true }), overrides), 'printMessage');
    assert.equal(resolveShortcutAction(keyEvent('P', { ctrlKey: true, shiftKey: true }), overrides), 'toggleStar');
    assert.equal(shortcutBindingFromEvent(keyEvent('E', { ctrlKey: true, shiftKey: true })), 'ctrl+shift+e');
  });

  it('treats modifier order and case as the same binding', () => {
    assert.deepEqual(getShortcutConflicts({ toggleStar: 'shift+ctrl+U' }), [
      { key: 'ctrl+shift+u', loser: 'unsubscribe', winner: 'toggleStar' },
    ]);
  });
});

describe('on a Mac', () => {
  it('Cmd is the command modifier and Ctrl is not', () => {
    assert.equal(mac.resolveShortcutAction(keyEvent('U', { metaKey: true, shiftKey: true })), 'unsubscribe');
    assert.notEqual(mac.resolveShortcutAction(keyEvent('U', { ctrlKey: true, shiftKey: true })), 'unsubscribe');
    assert.notEqual(resolveShortcutAction(keyEvent('U', { metaKey: true, shiftKey: true })), 'unsubscribe', 'and Cmd is not it elsewhere');
  });
});
