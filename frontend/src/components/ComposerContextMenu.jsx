import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useUiScale, descale } from '../hooks/useUiScale.js';
import { isInTable } from '@tiptap/pm/tables';
import { TextSelection } from '@tiptap/pm/state';
import ColorMenuSection, { HIGHLIGHT_COLORS } from './ColorMenuSection.jsx';
import { selectedTableCells, shadeTableCells, alignTableCells, setTableBorders, splitTableCell, splitTable, deleteTablePart } from '../utils/editorTableActions.js';

function submenuAnchor(button) {
  const row = button.getBoundingClientRect();
  const panel = button.closest('[role="menu"]').getBoundingClientRect();
  // Anchor to the panel edge so adjacent menus do not cover the parent's hover area.
  return { left: panel.left, right: panel.right, top: row.top, bottom: row.bottom };
}

function MenuPanel({ items = [], content, point, anchor, scale, autoFocus, onSubmenu, onBack, onClose, onScroll }) {
  const ref = useRef(null);
  const [position, setPosition] = useState(null);
  const positioned = position !== null;
  useLayoutEffect(() => {
    const panel = ref.current;
    const measure = () => {
      const rect = panel.getBoundingClientRect();
      const x = anchor ? (anchor.right + rect.width <= window.innerWidth - 4 ? anchor.right : anchor.left - rect.width) : point.x;
      const y = anchor ? anchor.top : point.y;
      const next = { x: Math.max(4, Math.min(x, window.innerWidth - rect.width - 4)), y: Math.max(4, Math.min(y, window.innerHeight - rect.height - 4)) };
      setPosition(previous => previous?.x === next.x && previous?.y === next.y ? previous : next);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(panel);
    window.addEventListener('resize', measure);
    return () => { observer.disconnect(); window.removeEventListener('resize', measure); };
  }, [point, anchor, scale]);

  useLayoutEffect(() => {
    if (positioned && autoFocus) ref.current.querySelector('button:not(:disabled)')?.focus({ preventScroll: true });
  }, [positioned, autoFocus]);

  return (
    <div ref={ref} role="menu" className="composer-context-menu" onScroll={onScroll} onContextMenu={() => onClose(false)}
      style={{ left: descale(position?.x ?? 0, scale), top: descale(position?.y ?? 0, scale),
        visibility: positioned ? 'visible' : 'hidden', maxHeight: descale(window.innerHeight - 8, scale) }}
      onKeyDown={event => {
        const buttons = [...ref.current.querySelectorAll('button:not(:disabled)')];
        const index = buttons.indexOf(document.activeElement);
        let next;
        if (event.key === 'ArrowDown') next = (index + 1) % buttons.length;
        if (event.key === 'ArrowUp') next = (index + buttons.length - 1) % buttons.length;
        if (event.key === 'Home') next = 0;
        if (event.key === 'End') next = buttons.length - 1;
        if (next != null) { event.preventDefault(); buttons[next]?.focus(); }
        if (event.key === 'ArrowLeft' && onBack) { event.preventDefault(); onBack(); }
        if (event.key === 'Escape' || event.key === 'Tab') { event.preventDefault(); onClose(); }
        event.stopPropagation();
      }}>
      {content}
      {items.map((item, index) => item == null ? <div key={`sep-${index}`} role="separator" className="composer-context-separator" /> : (
        <button key={item.id} type="button" role={item.checked == null ? 'menuitem' : 'menuitemcheckbox'}
          data-action={item.id} aria-checked={item.checked} aria-haspopup={item.children || item.render ? 'menu' : undefined}
          disabled={item.disabled} onMouseDown={event => event.preventDefault()}
          onMouseEnter={event => onSubmenu?.((item.children || item.render) && !item.disabled ? { item, anchor: submenuAnchor(event.currentTarget), trigger: event.currentTarget } : null)}
          onKeyDown={event => {
            if (event.key === 'ArrowRight' && (item.children || item.render)) {
              event.preventDefault(); event.stopPropagation();
              onSubmenu?.({ item, anchor: submenuAnchor(event.currentTarget), trigger: event.currentTarget, keyboard: true });
            }
          }}
          onClick={event => item.children || item.render ? onSubmenu?.({ item, anchor: submenuAnchor(event.currentTarget), trigger: event.currentTarget, keyboard: true }) : item.action()}>
          <span className="composer-context-check" aria-hidden="true">{item.checked ? '✓' : ''}</span>
          <span>{item.label}</span>
          {(item.children || item.render) && <span className="composer-context-arrow" aria-hidden="true">›</span>}
        </button>
      ))}
    </div>
  );
}

export default function ComposerContextMenu({ editor, onProperties }) {
  const { t } = useTranslation();
  const scale = useUiScale();
  const [menu, setMenu] = useState(null);
  const [submenu, setSubmenu] = useState(null);

  useEffect(() => {
    const target = editor.view.dom;
    const open = event => {
      const table = event.target.closest?.('table');
      if (!table || !target.contains(table)) {
        setMenu(null);
        return;
      }
      const cell = event.target.closest('td, th') || table.querySelector('td, th');
      if (!cell || !table.contains(cell)) return;
      const pos = editor.view.posAtDOM(cell, 0) - 1;
      // Preserve a multi-cell selection when the click falls within it.
      if (!selectedTableCells(editor.state).some(cell => cell.pos === pos)) {
        const selection = TextSelection.near(editor.state.doc.resolve(pos + 1));
        editor.view.dispatch(editor.state.tr.setSelection(selection));
      }
      if (!isInTable(editor.state)) return;
      event.preventDefault();
      event.stopPropagation();
      setSubmenu(null);
      setMenu({ x: event.clientX, y: event.clientY, selection: editor.state.selection, doc: editor.state.doc });
    };
    target.addEventListener('contextmenu', open);
    return () => target.removeEventListener('contextmenu', open);
  }, [editor]);

  useEffect(() => {
    if (!menu) return;
    const dismiss = event => {
      if (!event.target.closest?.('.composer-context-menu')) setMenu(null);
    };
    document.addEventListener('mousedown', dismiss, true);
    return () => document.removeEventListener('mousedown', dismiss, true);
  }, [menu]);

  if (!menu) return null;
  const close = (focus = true) => {
    setMenu(null);
    setSubmenu(null);
    if (focus) editor.view.focus();
  };
  const command = action => {
    if (editor.isDestroyed || editor.state.doc !== menu.doc) return;
    action(editor.chain().focus().command(({ tr }) => { tr.setSelection(menu.selection); return true; })).run();
  };
  const item = (id, label, action, options = {}) => ({
    id, label, action: () => { close(); action(); }, ...options,
  });
  const tableCommand = action => () => command(chain => chain.command(({ state, dispatch }) => action(state, dispatch)));
  const tableAction = (id, label, action) => item(id, label, tableCommand(action), { disabled: !action(editor.state) });
  const cellStyle = document.createElement('td').style;
  cellStyle.cssText = selectedTableCells(editor.state)[0]?.node.attrs.style || '';
  const tableItems = [
    { id: 'table-shading', label: t('compose.tableMenu.shading'), render: () => (
      <div style={{ padding: '8px 12px' }}>
        <ColorMenuSection title={t('compose.tableMenu.shading')} colors={HIGHLIGHT_COLORS}
          activeColor={cellStyle.backgroundColor}
          onColor={color => { close(); tableCommand(shadeTableCells(color))(); }}
          onClear={() => { close(); tableCommand(shadeTableCells(null))(); }}
          clearLabel={t('compose.toolbar.removeHighlight')} customColorLabel={t('compose.toolbar.customColor')}
          noColorLabel={t('compose.toolbar.noColor')} showNoColor />
      </div>
    ) },
    { id: 'table-align', label: t('compose.tableMenu.align'), children: [
      ['top', 'left', t('compose.tableMenu.topLeft')], ['top', 'center', t('compose.tableMenu.topCenter')], ['top', 'right', t('compose.tableMenu.topRight')],
      ['middle', 'left', t('compose.tableMenu.centerLeft')], ['middle', 'center', t('compose.table.alignCenter')], ['middle', 'right', t('compose.tableMenu.centerRight')],
      ['bottom', 'left', t('compose.tableMenu.bottomLeft')], ['bottom', 'center', t('compose.tableMenu.bottomCenter')], ['bottom', 'right', t('compose.tableMenu.bottomRight')],
    ].map(([vertical, horizontal, label]) => ({ ...tableAction(`cell-align-${vertical}-${horizontal}`, label, alignTableCells(vertical, horizontal)),
      checked: (cellStyle.verticalAlign || 'top') === vertical && (cellStyle.textAlign || 'left') === horizontal })) },
    { id: 'table-border', label: t('compose.table.border'), children: [
      tableAction('border-bottom', t('compose.tableMenu.bottomBorder'), setTableBorders('Bottom')),
      tableAction('border-top', t('compose.tableMenu.topBorder'), setTableBorders('Top')),
      tableAction('border-left', t('compose.tableMenu.leftBorder'), setTableBorders('Left')),
      tableAction('border-right', t('compose.tableMenu.rightBorder'), setTableBorders('Right')), null,
      tableAction('border-none', t('compose.tableMenu.noBorder'), setTableBorders('none')),
      tableAction('border-all', t('compose.tableMenu.allBorders'), setTableBorders('all')),
      tableAction('border-outside', t('compose.tableMenu.outsideBorders'), setTableBorders('outside')),
      tableAction('border-inside', t('compose.tableMenu.insideBorders'), setTableBorders('inside')),
    ] }, null,
    { id: 'table-insert', label: t('compose.context.insert'), children: [
      item('column-left', t('compose.tableMenu.columnLeft'), () => command(chain => chain.addColumnBefore())),
      item('column-right', t('compose.tableMenu.columnRight'), () => command(chain => chain.addColumnAfter())),
      item('row-above', t('compose.tableMenu.rowAbove'), () => command(chain => chain.addRowBefore())),
      item('row-below', t('compose.tableMenu.rowBelow'), () => command(chain => chain.addRowAfter())),
    ] },
    { id: 'table-delete', label: t('common.delete'), children: [
      tableAction('delete-rows', t('compose.table.rows'), deleteTablePart('rows')),
      tableAction('delete-columns', t('compose.table.columns'), deleteTablePart('columns')),
      item('delete-table', t('compose.context.table'), () => command(chain => chain.deleteTable())),
    ] },
    { id: 'table-split-cells', label: t('compose.tableMenu.splitCells'), children: [
      tableAction('split-horizontal', t('compose.tableMenu.horizontally'), splitTableCell('horizontal')),
      tableAction('split-vertical', t('compose.tableMenu.vertically'), splitTableCell('vertical')),
    ] },
    item('table-merge', t('compose.tableMenu.mergeCells'), () => command(chain => chain.mergeCells()), { disabled: !editor.can().mergeCells() }),
    tableAction('table-split', t('compose.tableMenu.splitTable'), splitTable), null,
    item('table-properties', t('compose.tableMenu.properties'), () => onProperties(menu.selection)),
  ];
  const openSubmenu = next => setSubmenu(current =>
    current && current.trigger === next?.trigger && !next.keyboard ? current : next);
  return <>
    <MenuPanel items={tableItems} point={menu} scale={scale} autoFocus onSubmenu={openSubmenu}
      onClose={close} onScroll={() => setSubmenu(null)} />
    {submenu && <MenuPanel key={submenu.item.id} items={submenu.item.children}
      content={submenu.item.render?.()} point={menu} anchor={submenu.anchor} scale={scale}
      autoFocus={submenu.keyboard} onClose={close}
      onBack={() => { submenu.trigger.focus(); setSubmenu(null); }} />}
  </>;
}
