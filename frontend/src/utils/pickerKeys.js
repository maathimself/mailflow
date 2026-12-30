// A folder picker used from the keyboard (#849): its filter field has focus when it opens; ↓ and ↑
// move through its rows, Enter on a row picks it, and Enter in the filter picks the first folder it
// matched (any row but an "action" one). Rows are marked data-picker-row ("folder", "contact", or
// "action" for a plugin's extra entry) and
// are focusable (tabIndex -1), so the browser's focus ring shows which one Enter would pick.
//
// While the picker has focus, its keys stay in it: a letter typed on a row goes into the filter
// rather than reaching a shortcut, where "e" would archive the message. Escape is left to close it.
export function pickerKeyDown(event, container, { onType } = {}) {
  if (!container || event.key === 'Escape') return;
  event.stopPropagation();
  const rows = [...container.querySelectorAll('[data-picker-row]')];
  const field = container.querySelector('input');
  const active = container.ownerDocument.activeElement;
  const at = rows.indexOf(active);

  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    if (!rows.length) return;
    const next = event.key === 'ArrowDown' ? Math.min(at + 1, rows.length - 1) : at - 1;
    if (next < 0) { field?.focus(); return; }
    rows[next].focus();
    rows[next].scrollIntoView?.({ block: 'nearest' });
    return;
  }
  if (event.key === 'Enter') {
    if (at >= 0) {
      event.preventDefault();
      rows[at].click();
    } else if (active === field && field.value.trim()) {
      const first = container.querySelector('[data-picker-row]:not([data-picker-row="action"])');
      if (first) { event.preventDefault(); first.click(); }
    }
    return;
  }
  // A character typed on a row: back to the filter with it.
  if (at >= 0 && field && event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
    event.preventDefault();
    field.focus();
    onType?.(event.key);
  }
}
