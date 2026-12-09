// Download a message's raw RFC 822 source as an .eml file (#381). A same-origin download link
// carries the session cookie; the route sets the Content-Disposition filename. Shared by the
// message pane (desktop toolbar and mobile More menu) and the message-list context menu. In the
// Android app, saveUrl fetches it and hands it to the app instead (#857).
import { saveUrl } from './saveFile.js';

export function emlDownloadUrl(messageId) {
  return `/api/mail/messages/${encodeURIComponent(messageId)}/raw.eml`;
}

// Returns false when there is nothing to download (no id) or no document to click in.
export function downloadEml(messageId, doc = globalThis.document) {
  if (!messageId || !doc?.body) return false;
  saveUrl(emlDownloadUrl(messageId), { fallbackName: 'message.eml', doc });
  return true;
}
