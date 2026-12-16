// Saving a file to the device (#857). A browser saves what a download link points at; Android's
// WebView ignores those links, so in the Android app the page fetches the file itself and hands
// the bytes to the app in pieces (window.mailflowNative.downloads, injected by the app for the
// configured MailFlow host only), and the app writes them to Downloads. An app too old to offer
// that gets the link, as before.

// The store and translations only when there is something to announce, so the browser path (and
// a module importing this one) does not load them.
async function notify(notification) {
  const [{ default: i18n }, { useStore }] = await Promise.all([import('../i18n.js'), import('../store/index.js')]);
  useStore.getState().addNotification({
    ...notification, title: i18n.t(notification.title),
    ...(notification.bodyKey ? { body: i18n.t(notification.bodyKey) } : {}),
  });
}

// Bytes per piece, before base64. Small enough that no single message to the app is large.
export const NATIVE_CHUNK_BYTES = 512 * 1024;

function nativeDownloads() {
  const downloads = globalThis.window?.mailflowNative?.downloads;
  return downloads && typeof downloads.begin === 'function' ? downloads : null;
}

export function savesNatively() {
  return Boolean(nativeDownloads());
}

// The Android app can also print a PDF or an image handed over the same way (#890): its WebView
// ignores window.print(). An app too old to offer it leaves the page's own print.
export function printsNatively() {
  return typeof nativeDownloads()?.print === 'function';
}

function clickLink(href, filename, doc) {
  const a = doc.createElement('a');
  a.href = href;
  a.download = filename || '';
  doc.body.appendChild(a);
  a.click();
  a.remove();
}

async function toBase64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  // In slices: fromCharCode with one argument per byte overflows the call stack on a large array.
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return globalThis.btoa(binary);
}

// The name the server gave the file: the RFC 5987 filename* when there is one (it carries the
// true name; the plain filename is an ASCII stand-in), else the quoted or bare filename.
export function filenameFromDisposition(header) {
  if (!header) return null;
  const extended = /filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i.exec(header);
  if (extended) {
    try { return decodeURIComponent(extended[2].trim()); } catch { /* fall through to filename */ }
  }
  const plain = /filename\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;]+))/i.exec(header);
  if (!plain) return null;
  return (plain[1] !== undefined ? plain[1].replace(/\\(.)/g, '$1') : plain[2]).trim() || null;
}

// Sends the blob to the app in pieces, then finish saves it (or, with print, opens the print dialog).
async function saveNatively(native, blob, filename, { print = false } = {}) {
  const started = await native.begin({ name: filename || 'download', type: blob.type || '', size: blob.size, ...(print ? { print: true } : {}) });
  if (!started?.id) throw new Error('The app could not start the download.');
  try {
    for (let offset = 0; offset < blob.size; offset += NATIVE_CHUNK_BYTES) {
      const data = await toBase64(blob.slice(offset, offset + NATIVE_CHUNK_BYTES));
      const written = await native.chunk({ id: started.id, data });
      if (!written?.ok) throw new Error('The app could not write the download.');
    }
    if (print) {
      const printing = await native.print({ id: started.id });
      if (!printing?.printing) throw new Error(printing?.error || 'The app could not open the print dialog.');
      return printing;
    }
    const done = await native.finish({ id: started.id });
    // `choosing`: Android 9 and older ask where to save, and the app reports the result itself.
    if (!done?.saved && !done?.choosing) throw new Error('The app could not save the download.');
    return done;
  } catch (err) {
    Promise.resolve(native.cancel({ id: started.id })).catch(() => {});
    throw err;
  }
}

function announce(result) {
  if (result?.saved) notify({ type: 'info', title: 'downloads.saved', body: result.name || '' }).catch(() => {});
}

function announceFailure(err) {
  notify({ type: 'error', title: 'downloads.failed', body: err?.message || '' }).catch(() => {});
}

// Saves bytes the page already holds. Resolves to false when the save failed (already announced).
export async function saveBlob(blob, filename, doc = globalThis.document) {
  const native = nativeDownloads();
  if (!native) {
    const url = URL.createObjectURL(blob);
    clickLink(url, filename, doc);
    // Not at once: some browsers read the object URL after the click returns.
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    return true;
  }
  try {
    announce(await saveNatively(native, blob, filename));
    return true;
  } catch (err) {
    announceFailure(err);
    return false;
  }
}

// Saves what a same-origin URL serves, named by its Content-Disposition. In a browser this is a
// download link, so an error body (an expired session, a size cap) fails in the downloads panel
// rather than replacing the app.
export async function saveUrl(url, { fallbackName = 'download', doc = globalThis.document } = {}) {
  const native = nativeDownloads();
  if (!native) {
    clickLink(url, '', doc);
    return true;
  }
  try {
    const res = await fetch(url, { credentials: 'include' });
    if (!res.ok) {
      let message = '';
      try { message = (await res.json())?.error || ''; } catch { /* not json */ }
      throw new Error(message || `HTTP ${res.status}`);
    }
    const blob = await res.blob();
    const name = filenameFromDisposition(res.headers.get('content-disposition')) || fallbackName;
    announce(await saveNatively(native, blob, name));
    return true;
  } catch (err) {
    announceFailure(err);
    return false;
  }
}

// Prints a PDF or an image in the Android app's print dialog. Resolves to false when that failed
// (already announced). Only for when printsNatively().
// A password-protected PDF cannot be handed to Android's print service: say so instead.
export function notifyPrintLocked() {
  notify({ type: 'error', title: 'message.preview.printFailed', bodyKey: 'message.preview.printLocked' }).catch(() => {});
}

export async function printBlobNatively(blob, filename) {
  const native = nativeDownloads();
  if (!native || typeof native.print !== 'function') return false;
  try {
    await saveNatively(native, blob, filename, { print: true });
    return true;
  } catch (err) {
    notify({ type: 'error', title: 'message.preview.printFailed', body: err?.message || '' }).catch(() => {});
    return false;
  }
}
