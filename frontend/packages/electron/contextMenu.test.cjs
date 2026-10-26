const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { buildContextMenu } = require('./contextMenu.cjs');

const source = readFileSync(path.join(__dirname, 'main.cjs'), 'utf8');
const menuSource = source.slice(source.indexOf('function showContextMenu('), source.indexOf('\nfunction getDefaultWindowBounds('));

function openMenu(params) {
  let template;
  let popup;
  const replacements = [];
  const owner = {};
  const contents = { replaceMisspelling: word => replacements.push(word) };
  const context = vm.createContext({
    Menu: { buildFromTemplate(items) { template = items; return { popup(options) { popup = options; } }; } },
    BrowserWindow: { fromWebContents(target) { assert.equal(target, contents); return owner; } },
    mainWindow: {},
    buildContextMenu,
  });
  vm.runInContext(`${menuSource}\nthis.showContextMenu = showContextMenu;`, context);
  context.showContextMenu(contents, params);
  return { template, popup, owner, replacements };
}

test('spelling suggestions precede editing actions and replace the clicked misspelling', () => {
  const { template, popup, owner, replacements } = openMenu({
    isEditable: true, misspelledWord: 'helo', dictionarySuggestions: ['hello', 'help'],
  });
  assert.deepEqual(Array.from(template.slice(0, 2), item => item.label), ['hello', 'help']);
  assert.equal(template[2].type, 'separator');
  assert.equal(template[3].role, 'cut');
  assert.equal(popup.window, owner);
  assert.deepEqual(replacements, []);
  template[1].click();
  assert.deepEqual(replacements, ['help']);
  template[0].click();
  assert.deepEqual(replacements, ['help', 'hello']);
});

test('empty or unavailable suggestions leave the native editing actions intact', () => {
  for (const dictionarySuggestions of [[], undefined]) {
    const { template } = openMenu({ isEditable: true, misspelledWord: 'helo', dictionarySuggestions });
    assert.deepEqual(Array.from(template, item => item.role || item.type), ['cut', 'copy', 'paste', 'separator', 'selectAll']);
  }
});

test('correctly spelled text does not add spelling actions', () => {
  const { template } = openMenu({ isEditable: true, misspelledWord: '', dictionarySuggestions: ['hello'] });
  assert.equal(template[0].role, 'cut');
});

test('noneditable selections offer Print without spelling actions', () => {
  const { template } = openMenu({ isEditable: false, selectionText: 'helo', misspelledWord: 'helo', dictionarySuggestions: ['hello'] });
  assert.deepEqual(Array.from(template, item => item.role || item.type || item.label), ['copy', 'selectAll', 'separator', 'Print']);
});

function menu(params) {
  const actions = [];
  const items = buildContextMenu(params, {
    openLink: url => actions.push(['open', url]), copyText: text => actions.push(['copy', text]),
    print: () => actions.push(['print']),
  });
  return { items, actions, labels: items.map(item => item.label).filter(Boolean) };
}

test('selected text offers Print alongside Copy and Select All', () => {
  const { items, labels, actions } = menu({ selectionText: 'Selected email text' });
  assert.deepEqual(labels, ['Copy', 'Select All', 'Print']);
  items.find(item => item.label === 'Print').click();
  assert.deepEqual(actions, [['print']]);
});

test('image menus offer Print and preserve linked-image actions without duplicates', () => {
  const { items, labels, actions } = menu({ mediaType: 'image', srcURL: 'https://mail.test/image', linkURL: 'https://example.test', selectionText: 'Text' });
  assert.deepEqual(labels, ['Open Link', 'Copy Link', 'Copy Image Address', 'Copy', 'Select All', 'Print']);
  items.find(item => item.label === 'Copy Image Address').click();
  items.find(item => item.label === 'Print').click();
  assert.deepEqual(actions, [['copy', 'https://mail.test/image'], ['print']]);
  assert.deepEqual(menu({ mediaType: 'image', srcURL: 'data:image/png;base64,AA' }).labels, ['Copy Image Address', 'Print']);
});

test('editable controls, empty space, and bare links keep their existing menus', () => {
  assert.deepEqual(menu({ isEditable: true, selectionText: 'Draft' }).labels, ['Cut', 'Copy', 'Paste', 'Select All']);
  assert.deepEqual(menu({}).labels, []);
  assert.deepEqual(menu({ linkURL: 'https://example.test' }).labels, ['Open Link', 'Copy Link']);
});
