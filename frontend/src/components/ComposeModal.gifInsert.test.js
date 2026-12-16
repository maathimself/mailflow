// #885: an image inserted into the composer is redrawn at most 800 px wide, which keeps only the
// first frame of an animated GIF. A GIF keeps its own bytes; a wide one gets a width instead.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Buffer } from 'node:buffer';
import { registerHooks } from 'node:module';
import { JSDOM } from 'jsdom';
import { transform } from 'sucrase';

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('react-i18next/dist/es/index.js') || url.endsWith('/react-i18next')) {
      return { format: 'module', shortCircuit: true, source: [
        'export const useTranslation = () => ({ t: (k, o) => (o ? `${k} ${JSON.stringify(o)}` : k), i18n: { language: "en", changeLanguage: () => {} } });',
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
  window: dom.window, document: dom.window.document,
  localStorage: dom.window.localStorage, CustomEvent: dom.window.CustomEvent,
  Node: dom.window.Node, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement,
  getComputedStyle: dom.window.getComputedStyle, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  IS_REACT_ACT_ENVIRONMENT: true,
  FileReader: dom.window.FileReader, File: dom.window.File,
});
dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
dom.window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
globalThis.__VITE_ENV__ = { MODE: 'test', DEV: false, PROD: true };
globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '' });


// jsdom decodes no images: this one reports the width the test sets, from the bytes' size.
let decodedWidth = 0;
dom.window.Image = class {
  set src(value) { this._src = value; this.naturalWidth = decodedWidth; this.width = decodedWidth; setTimeout(() => this.onload?.(), 0); }
  get src() { return this._src; }
};

const { prepareEditorImage, editorImageAttrs } = await import('./ComposeModal.jsx');

// A real two-frame GIF header is not needed: the bytes only have to come back unchanged.
const GIF = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 2, 3, 4, 5, 250, 251]);
const asFile = (bytes, type) => new dom.window.File([bytes], 'x', { type });

test('a GIF keeps its own bytes, so its animation survives', async () => {
  decodedWidth = 320;
  const image = await prepareEditorImage(asFile(GIF, 'image/gif'));
  assert.equal(image.src, `data:image/gif;base64,${Buffer.from(GIF).toString('base64')}`);
  assert.equal(image.width, null, 'a narrow GIF keeps its own size');
  assert.deepEqual(editorImageAttrs(image), { src: image.src });
});

test('a GIF wider than the limit is shown at the limit, not redrawn', async () => {
  decodedWidth = 1600;
  const image = await prepareEditorImage(asFile(GIF, 'image/gif'));
  assert.ok(image.src.startsWith('data:image/gif;base64,'));
  assert.equal(image.width, 800);
  assert.deepEqual(editorImageAttrs(image), { src: image.src, width: 800 });
});

test('a GIF over the size limit is redrawn like any other image, so a body stays sendable', async () => {
  // The redraw path, stubbed: jsdom has no canvas.
  const created = [];
  globalThis.URL.createObjectURL = () => 'blob:e2e';
  globalThis.URL.revokeObjectURL = () => {};
  dom.window.HTMLCanvasElement.prototype.getContext = () => ({ drawImage() {} });
  dom.window.HTMLCanvasElement.prototype.toDataURL = function (type) { created.push(type); return `data:${type};base64,REDRAWN`; };
  decodedWidth = 320;
  const over = await prepareEditorImage(asFile(GIF, 'image/gif'), 800, { maxGifBytes: GIF.length - 1 });
  assert.equal(over.src, 'data:image/jpeg;base64,REDRAWN');
  const under = await prepareEditorImage(asFile(GIF, 'image/gif'), 800, { maxGifBytes: GIF.length });
  assert.ok(under.src.startsWith('data:image/gif;base64,'), 'a GIF at the limit is kept');
  assert.deepEqual(created, ['image/jpeg']);
});
