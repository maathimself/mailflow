// #857: in the Android app a download link does nothing, so files go to the app in pieces.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
registerHooks({ load(url, context, nextLoad) {
  return url.endsWith('.json') ? { format: 'module', source: `export default ${readFileSync(new URL(url), 'utf8')}`, shortCircuit: true } : nextLoad(url, context);
} });
const mem = new Map();
globalThis.localStorage = {
  getItem: k => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => mem.set(k, String(v)),
  removeItem: k => mem.delete(k),
};
const { NATIVE_CHUNK_BYTES, filenameFromDisposition, saveBlob, saveUrl, savesNatively, printsNatively, printBlobNatively } = await import('./saveFile.js');
const { useStore } = await import('../store/index.js');
// After the store, which would otherwise register page listeners on a document this test lacks.
globalThis.window = globalThis.window || new EventTarget();

function fakeDocument() {
  const clicks = [];
  return {
    clicks,
    body: { appendChild() {} },
    createElement() {
      const el = { href: '', download: undefined, click() { clicks.push([el.href, el.download]); }, remove() {} };
      return el;
    },
  };
}

// The app's side: keeps what it was sent, so the test can check the bytes arrived whole.
function fakeApp({ failChunkAt = -1 } = {}) {
  const app = { begun: [], pieces: [], finished: 0, cancelled: 0 };
  app.downloads = {
    begin: async args => { app.begun.push(args); return { id: 'd1' }; },
    chunk: async ({ id, data }) => {
      if (id !== 'd1') return null;
      if (app.pieces.length === failChunkAt) return { error: 'disk full' };
      app.pieces.push(Buffer.from(data, 'base64'));
      return { ok: true };
    },
    finish: async () => { app.finished += 1; return { saved: true, name: app.begun[0].name }; },
    cancel: async () => { app.cancelled += 1; return { cancelled: true }; },
  };
  return app;
}

const settle = () => new Promise(resolve => globalThis.setImmediate(resolve));
const lastNotice = () => useStore.getState().notifications[0];

beforeEach(() => { useStore.setState({ notifications: [] }); });
afterEach(() => { delete window.mailflowNative; delete globalThis.fetch; });

describe('filenameFromDisposition', () => {
  it('prefers the UTF-8 name the server sends alongside its ASCII stand-in', () => {
    assert.equal(filenameFromDisposition(`attachment; filename="Fatura _.pdf"; filename*=UTF-8''Fatura%20%C3%A7.pdf`), 'Fatura ç.pdf');
  });
  it('reads a quoted or bare filename', () => {
    assert.equal(filenameFromDisposition('attachment; filename="mailflow-backup-x-full.json.gz"'), 'mailflow-backup-x-full.json.gz');
    assert.equal(filenameFromDisposition('attachment; filename=report.csv'), 'report.csv');
  });
  it('gives nothing when there is no name', () => {
    assert.equal(filenameFromDisposition(null), null);
    assert.equal(filenameFromDisposition('attachment'), null);
  });
});

describe('in a browser', () => {
  it('clicks a download link for bytes the page holds', async () => {
    const doc = fakeDocument();
    assert.equal(savesNatively(), false);
    assert.equal(await saveBlob(new Blob(['x']), 'a.txt', doc), true);
    assert.equal(doc.clicks.length, 1);
    assert.match(doc.clicks[0][0], /^blob:/);
    assert.equal(doc.clicks[0][1], 'a.txt');
  });
  it('clicks a download link for a URL, before anything is awaited', () => {
    const doc = fakeDocument();
    saveUrl('/api/mail/messages/m1/raw.eml', { doc });
    assert.deepEqual(doc.clicks, [['/api/mail/messages/m1/raw.eml', '']]);
  });
});

describe('in the Android app', () => {
  it('hands the bytes over in pieces that add up to the file, then says where it went', async () => {
    const app = fakeApp();
    window.mailflowNative = { downloads: app.downloads };
    const bytes = new Uint8Array(NATIVE_CHUNK_BYTES * 2 + 123).map((_, i) => i % 251);
    const doc = fakeDocument();
    assert.equal(await saveBlob(new Blob([bytes], { type: 'application/pdf' }), 'Boleto.pdf', doc), true);
    assert.deepEqual(doc.clicks, [], 'no download link');
    assert.deepEqual(app.begun, [{ name: 'Boleto.pdf', type: 'application/pdf', size: bytes.length }]);
    assert.equal(app.pieces.length, 3);
    assert.deepEqual(new Uint8Array(Buffer.concat(app.pieces)), bytes);
    assert.equal(app.finished, 1);
    await settle(); await settle();
    assert.equal(lastNotice()?.type, 'info');
    assert.equal(lastNotice()?.body, 'Boleto.pdf');
  });

  it('cancels and says so when the app cannot write a piece', async () => {
    const app = fakeApp({ failChunkAt: 1 });
    window.mailflowNative = { downloads: app.downloads };
    const ok = await saveBlob(new Blob([new Uint8Array(NATIVE_CHUNK_BYTES * 2)]), 'big.bin');
    assert.equal(ok, false);
    assert.equal(app.cancelled, 1);
    assert.equal(app.finished, 0);
    await settle(); await settle();
    assert.equal(lastNotice()?.type, 'error');
  });

  it('fetches a URL itself and saves it under the name the server gave', async () => {
    const app = fakeApp();
    window.mailflowNative = { downloads: app.downloads };
    const requested = [];
    globalThis.fetch = async (url, init) => {
      requested.push([url, init.credentials]);
      return new Response('Subject: hi\r\n\r\nbody', {
        status: 200, headers: { 'Content-Disposition': `attachment; filename="hi.eml"; filename*=UTF-8''hi.eml` },
      });
    };
    const doc = fakeDocument();
    assert.equal(await saveUrl('/api/mail/messages/m1/raw.eml', { fallbackName: 'message.eml', doc }), true);
    assert.deepEqual(requested, [['/api/mail/messages/m1/raw.eml', 'include']]);
    assert.deepEqual(doc.clicks, []);
    assert.equal(app.begun[0].name, 'hi.eml');
    assert.equal(Buffer.concat(app.pieces).toString(), 'Subject: hi\r\n\r\nbody');
  });

  it('reports the server error instead of saving it as the file', async () => {
    const app = fakeApp();
    window.mailflowNative = { downloads: app.downloads };
    globalThis.fetch = async () => new Response(JSON.stringify({ error: 'Too large to zip' }), { status: 413 });
    assert.equal(await saveUrl('/api/mail/messages/m1/attachments.zip'), false);
    assert.deepEqual(app.begun, []);
    await settle(); await settle();
    assert.equal(lastNotice()?.type, 'error');
    assert.equal(lastNotice()?.body, 'Too large to zip');
  });

  it('an app too old to take files still gets the download link', () => {
    window.mailflowNative = { platform: 'android' };
    const doc = fakeDocument();
    saveUrl('/x', { doc });
    assert.equal(doc.clicks.length, 1);
  });
});

// #890: the Android app's WebView ignores window.print(), so the preview hands the file to the app.
describe('printBlobNatively', () => {
  const withPrint = (app, answer = { printing: true }) => {
    app.printed = [];
    app.downloads.print = async ({ id }) => { app.printed.push(id); return answer; };
    return app;
  };

  it('is offered only by an app that can print', () => {
    assert.equal(printsNatively(), false);
    window.mailflowNative = { downloads: fakeApp().downloads };
    assert.equal(printsNatively(), false, 'an app with downloads but no print');
    window.mailflowNative = { downloads: withPrint(fakeApp()).downloads };
    assert.equal(printsNatively(), true);
  });

  it('sends the bytes marked for print, then prints instead of saving', async () => {
    const app = withPrint(fakeApp());
    window.mailflowNative = { downloads: app.downloads };
    const bytes = Buffer.alloc(NATIVE_CHUNK_BYTES + 10, 7);
    assert.equal(await printBlobNatively(new Blob([bytes], { type: 'application/pdf' }), 'report.pdf'), true);
    assert.deepEqual(app.begun, [{ name: 'report.pdf', type: 'application/pdf', size: bytes.length, print: true }]);
    assert.deepEqual(Buffer.concat(app.pieces), bytes);
    assert.deepEqual(app.printed, ['d1']);
    assert.equal(app.finished, 0, 'nothing is saved to Downloads');
  });

  it('says so when the app could not print, and cancels', async () => {
    const app = withPrint(fakeApp(), { error: 'Could not open the print dialog' });
    window.mailflowNative = { downloads: app.downloads };
    assert.equal(await printBlobNatively(new Blob(['x'], { type: 'image/png' }), 'a.png'), false);
    assert.equal(app.cancelled, 1);
    await settle(); await settle();
    assert.equal(lastNotice()?.type, 'error');
    assert.match(lastNotice()?.body, /print dialog/);
  });

  it('does nothing without an app that prints', async () => {
    assert.equal(await printBlobNatively(new Blob(['x']), 'a.pdf'), false);
  });
});
