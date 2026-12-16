import { Extension } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';

const DIRECTIONS = ['ltr', 'rtl', 'auto'];

// A dir attribute for the composer's blocks, empty until a direction is picked, so mail written
// without one is sent as before. Tiptap's own textDirection option would put a dir on every block
// instead. Its setTextDirection command writes whichever dir attributes the schema has, so it is
// the command the toolbar uses.
//
// A list has the attribute where its items would be the obvious place: an item's dir moves its
// bullet to the right and leaves the list's indent on the left, so the bullet lands outside the
// message.
export const BlockDirection = Extension.create({
  name: 'blockDirection',

  addOptions() {
    return { types: ['paragraph', 'heading'], listTypes: ['bulletList', 'orderedList'] };
  },

  addGlobalAttributes() {
    return [{
      types: [...this.options.types, ...this.options.listTypes],
      attributes: {
        dir: {
          default: null,
          parseHTML: el => {
            const dir = el.getAttribute('dir')?.trim().toLowerCase();
            return DIRECTIONS.includes(dir) ? dir : null;
          },
          renderHTML: attrs => attrs.dir ? { dir: attrs.dir } : {},
        },
      },
    }];
  },

  addProseMirrorPlugins() {
    const { listTypes } = this.options;
    return [new Plugin({
      key: new PluginKey('blockDirection'),
      // A list made around a paragraph that already has a direction starts without one. It takes
      // its first item's, however the list was made: the toolbar, a shortcut or typing "- ".
      appendTransaction: (transactions, oldState, newState) => {
        if (!transactions.some(tr => tr.docChanged)) return null;
        const tr = newState.tr;
        newState.doc.descendants((node, pos) => {
          if (node.isTextblock) return false;
          if (!listTypes.includes(node.type.name) || node.attrs.dir) return true;
          const dir = node.firstChild?.firstChild?.attrs.dir;
          if (dir) tr.setNodeAttribute(pos, 'dir', dir);
          return true;
        });
        return tr.steps.length ? tr : null;
      },
    })];
  },
});
