import { XMLParser, XMLValidator, XMLBuilder } from 'fast-xml-parser';
import sharp from 'sharp';

const elements = new Set('svg g defs title desc path rect circle ellipse line polyline polygon linearGradient radialGradient stop text tspan clipPath'.split(' '));
const attributes = new Set('version baseProfile xmlns zoomAndPan externalResourcesRequired d x y width height cx cy r rx ry fx fy x1 y1 x2 y2 points transform viewBox fill fill-opacity fill-rule stroke stroke-width stroke-linecap stroke-linejoin stroke-miterlimit stroke-dasharray stroke-dashoffset stroke-opacity opacity offset stop-color stop-opacity gradientUnits gradientTransform spreadMethod id clip-path clip-rule font-family font-size font-style font-weight text-anchor'.split(' '));
const options = { ignoreAttributes: false, attributeNamePrefix: '@_', preserveOrder: true, processEntities: false, parseTagValue: false, parseAttributeValue: false };

export async function sanitizeBimiSvg(bytes) {
  try {
    if (!Buffer.isBuffer(bytes) || bytes.length > 32768) return null;
    const input = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (XMLValidator.validate(input) !== true) return null;
    // Validate and remove comments before rejecting declarations or parsing.
    const uncommented = input.replace(/<!--(?:[^-]|-(?!-))*-->/g, '');
    if (/&(?!amp;|lt;|gt;|quot;|apos;)|<!|<\?(?!xml\s)/i.test(uncommented) || (uncommented.match(/<\?xml\s/gi) || []).length > 1) return null;
    const tree = new XMLParser(options).parse(uncommented.replace(/^\s*<\?xml\s[^?]*\?>/i, ''));
    if (tree.length !== 1 || !tree[0].svg) return null;
    const root = tree[0][':@'] || {};
    if (root['@_version'] !== '1.2' || root['@_baseProfile'] !== 'tiny-ps' || root['@_xmlns'] !== 'http://www.w3.org/2000/svg') return null;
    if (root['@_viewBox'] !== undefined) {
      const view = String(root['@_viewBox']).trim().split(/[\s,]+/).map(Number);
      if (view.length !== 4 || view.some(n => !Number.isFinite(n)) || view[2] <= 0 || view[2] !== view[3]) return null;
    } else {
      const length = value => {
        if (typeof value !== 'string') return NaN;
        const match = /^([+]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)(px|in|cm|mm|pt|pc)?$/i.exec(value.trim());
        if (!match) return NaN;
        const scale = { px: 1, in: 96, cm: 96 / 2.54, mm: 96 / 25.4, pt: 96 / 72, pc: 16 };
        return Number(match[1]) * scale[(match[2] || 'px').toLowerCase()];
      };
      const width = length(root['@_width']);
      const height = length(root['@_height']);
      if (!Number.isFinite(width) || width <= 0 || width > 1024 || width !== height) return null;
    }
    if (root['@_zoomAndPan'] !== undefined && root['@_zoomAndPan'] !== 'disable') return null;
    if (root['@_externalResourcesRequired'] !== undefined && root['@_externalResourcesRequired'] !== 'false') return null;
    const ids = new Set();
    const refs = [];
    const visit = nodes => {
      for (const node of nodes) {
        const names = Object.keys(node).filter(k => k !== ':@');
        if (names.length !== 1) return false;
        const name = names[0];
        if (name === '#text') continue;
        if (!elements.has(name) || !Array.isArray(node[name])) return false;
        for (const [key, value] of Object.entries(node[':@'] || {})) {
          const attr = key.slice(2);
          if (!key.startsWith('@_') || !attributes.has(attr) || typeof value !== 'string' ||
              (/[&"<]/.test(value)) || value.includes('\\') || value.includes('/*') || [...value].some(char => char.charCodeAt(0) < 32)) return false;
          if ((attr === 'zoomAndPan' || attr === 'externalResourcesRequired') && node !== tree[0]) return false;
          if (attr === 'id') { if (!/^[a-zA-Z_][\w.-]*$/.test(value) || ids.has(value)) return false; ids.add(value); }
          if (/url\s*\(/i.test(value)) {
            const match = /^url\(#([a-zA-Z_][\w.-]*)\)$/.exec(value);
            if (!match) return false;
            refs.push(match[1]);
          }
        }
        if (!visit(node[name])) return false;
      }
      return true;
    };
    if (!visit(tree) || refs.some(id => !ids.has(id))) return null;
    const svg = new XMLBuilder(options).build(tree);
    const png = await sharp(Buffer.from(svg), { limitInputPixels: 1024 * 1024 }).resize(128, 128).png().toBuffer();
    return png.length <= 65536 ? png : null;
  } catch { return null; }
}
