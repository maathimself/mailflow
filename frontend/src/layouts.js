// Each layout defines the structural arrangement of the three-pane mail UI.
// labelKey / descriptionKey are the i18n keys the UI renders; label and
// description stay as the English fallback for any caller without a translate
// function (and for i18next's own fallback path).
// direction: 'row' = list beside reading pane; 'column' = list above reading pane
// listWidth: px width of the message list in row mode (null for column mode)
// rowPy / rowPx: vertical / horizontal padding inside each message row
// rail: on a desktop, a narrow navigation rail with a folder drawer and single-line message rows

export const LAYOUTS = {
  focused: {
    labelKey: 'messageList.layouts.focused.label',
    label: 'Focused',
    descriptionKey: 'messageList.layouts.focused.description',
    description: 'Minimal list panel, maximum reading area',
    direction: 'row',
    listWidth: 210,
    rowPy: 8,
    rowPx: 10,
  },

  compact: {
    labelKey: 'messageList.layouts.compact.label',
    label: 'Compact',
    descriptionKey: 'messageList.layouts.compact.description',
    description: 'Dense rows — fit more messages at once',
    direction: 'row',
    listWidth: 300,
    rowPy: 7,
    rowPx: 12,
  },

  comfortable: {
    labelKey: 'messageList.layouts.comfortable.label',
    label: 'Comfortable',
    descriptionKey: 'messageList.layouts.comfortable.description',
    description: 'Spacious rows with generous padding for easy scanning',
    direction: 'row',
    listWidth: 360,
    rowPy: 16,
    rowPx: 16,
  },

  wide: {
    labelKey: 'messageList.layouts.wide.label',
    label: 'Wide',
    descriptionKey: 'messageList.layouts.wide.description',
    description: 'Broad list shows longer subjects and previews',
    direction: 'row',
    listWidth: 560,
    rowPy: 13,
    rowPx: 16,
  },

  // #596: the list takes the whole width and a message opens in its place, with Back to return,
  // as on a phone. No reading pane beside the list.
  list: {
    labelKey: 'messageList.layouts.list.label',
    label: 'List first',
    descriptionKey: 'messageList.layouts.list.description',
    description: 'Full-width list; a message opens on its own',
    direction: 'row',
    listWidth: null,
    listFirst: true,
    rowPy: 13,
    rowPx: 20,
  },

  // #781: Gmail's arrangement. The list takes the whole width and a message opens in its place,
  // as in List first; the rest is the skin in gmail-layout.css, under data-mailflow-layout="gmail".
  gmail: {
    labelKey: 'messageList.layouts.gmail.label',
    label: 'Gmail',
    descriptionKey: 'messageList.layouts.gmail.description',
    description: 'Gmail-inspired full-width inbox and reading view',
    direction: 'row',
    listWidth: null,
    listFirst: true,
    rowPy: 10,
    rowPx: 16,
  },

  superhuman: {
    labelKey: 'messageList.layouts.superhuman.label',
    label: 'Superhuman',
    descriptionKey: 'messageList.layouts.superhuman.description',
    description: 'Keyboard-first list with a compact navigation rail',
    direction: 'row', listWidth: null, listFirst: true, rail: true,
    // Mobile uses the comfortable metrics; the compact desktop row is set in CSS.
    rowPy: 16, rowPx: 16,
  },

  vertical: {
    labelKey: 'messageList.layouts.vertical.label',
    label: 'Vertical Split',
    descriptionKey: 'messageList.layouts.vertical.description',
    description: 'Message list stacked above the reading pane',
    direction: 'column',
    listWidth: null,
    rowPy: 9,
    rowPx: 14,
  },
};

export const DEFAULT_LAYOUT = 'comfortable';

// Coerce a layout key to a known preset, falling back to the default. Guards
// against stale or removed presets persisted in localStorage or synced from the
// server — an unknown key (e.g. an old "classic" preset) must never reach a
// consumer, since it used to crash the message list (#207).
export function normalizeLayout(layoutKey) {
  return typeof layoutKey === 'string' && Object.hasOwn(LAYOUTS, layoutKey) ? layoutKey : DEFAULT_LAYOUT;
}

export function getLayout(layoutKey) {
  return LAYOUTS[normalizeLayout(layoutKey)];
}

// customListWidth: optional px override from drag-to-resize (persisted in localStorage).
// When provided it is applied instead of the preset listWidth.
export function applyLayout(layoutKey, customListWidth) {
  const normalized = normalizeLayout(layoutKey);
  const layout = LAYOUTS[normalized];
  const root = document.documentElement;
  root.setAttribute('data-mailflow-layout', normalized);
  root.style.setProperty('--layout-row-py', layout.rowPy + 'px');
  root.style.setProperty('--layout-row-px', layout.rowPx + 'px');
  if (layout.listWidth != null) {
    root.style.setProperty('--list-width', (customListWidth ?? layout.listWidth) + 'px');
  }
}
