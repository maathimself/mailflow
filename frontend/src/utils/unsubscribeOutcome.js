// What an answer from POST /messages/:id/unsubscribe means for the reader (#841). Only a one-click
// POST unsubscribes on the server. A URL or mailto is handed back for the user to finish: in the
// sender's page, or by sending the message their mail app opens. Neither is reported as done.
//   { kind: 'done' }                   one-click succeeded
//   { kind: 'open', target, noticeKey } open target; noticeKey says where to finish
//   { kind: 'error' }                  nothing usable came back
export function unsubscribeOutcome(result) {
  if (result?.type === 'one-click') return { kind: 'done' };
  if (result?.type === 'url' && result.url) {
    return { kind: 'open', target: result.url, noticeKey: 'message.unsubscribe.manual' };
  }
  if (result?.type === 'mailto' && result.mailto) {
    return { kind: 'open', target: result.mailto, noticeKey: 'message.unsubscribe.manualMailto' };
  }
  return { kind: 'error' };
}

// Opens a URL or mailto unsubscribe. With noopener, window.open returns null whether or not the
// page opened (the HTML spec requires it), so a blocked popup cannot be told from an open one;
// the Unsubscribe button stays, so it can be tried again.
export function openUnsubscribeTarget(target, open = (...args) => window.open(...args)) {
  open(target, '_blank', 'noopener,noreferrer');
}
