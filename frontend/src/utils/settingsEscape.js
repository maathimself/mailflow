// What Escape does in Settings (#866), decided once every handler has seen the key:
//   'blur'  in a text field: leave the field, as Escape in the search box does, so typing is
//           never lost to a stray key; Escape again closes Settings.
//   'close' anywhere else: close Settings, as its close button and a click outside it do.
//   null    when something else took the key (a shortcut being recorded, a dialog that closes
//           itself), or a menu or dialog inside Settings is open: Escape is for that first.
const TEXT_INPUT_TYPES = new Set(['', 'text', 'search', 'email', 'url', 'tel', 'password', 'number', 'date', 'datetime-local', 'time', 'month', 'week']);

export function isTextField(el) {
  if (!el) return false;
  if (el.isContentEditable) return true;
  const tag = el.tagName;
  if (tag === 'TEXTAREA') return true;
  return tag === 'INPUT' && TEXT_INPUT_TYPES.has((el.getAttribute('type') || '').toLowerCase());
}

export function settingsEscapeAction(event, doc = globalThis.document) {
  if (event?.key !== 'Escape' || event.defaultPrevented) return null;
  if (doc?.querySelector('[role="menu"], [role="dialog"], [role="listbox"]')) return null;
  return isTextField(event.target) ? 'blur' : 'close';
}
