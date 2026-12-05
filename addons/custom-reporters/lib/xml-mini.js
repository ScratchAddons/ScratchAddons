'use strict';

// tiny no-DOM xml parser, enough for scratch-blocks workspace xml

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: '\'' };
const decode = s => s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (m, e) => {
    if (e[0] === '#') {
        const code = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return String.fromCodePoint(code);
    }
    return Object.prototype.hasOwnProperty.call(ENTITIES, e) ? ENTITIES[e] : m;
});

const TOKEN = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<(\/?)([^\s>/]+)((?:\s+[^\s=>/]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
const ATTR = /([^\s=>/]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

function parseXml(src) {
    const root = { tag: '#root', attrs: {}, children: [], text: '' };
    const stack = [root];
    let m;
    TOKEN.lastIndex = 0;
    while ((m = TOKEN.exec(src)) !== null) {
        const top = stack[stack.length - 1];
        if (m[1] !== undefined) {
            top.text += m[1];
        } else if (m[3] !== undefined) {
            if (m[2]) {
                if (stack.length === 1) throw new Error(`XML: unexpected closing tag </${m[3]}>`);
                const closed = stack.pop();
                if (closed.tag !== m[3]) throw new Error(`XML: mismatched </${m[3]}>, expected </${closed.tag}>`);
            } else {
                const el = { tag: m[3], attrs: {}, children: [], text: '' };
                let a;
                ATTR.lastIndex = 0;
                while ((a = ATTR.exec(m[4])) !== null) el.attrs[a[1]] = decode(a[2] !== undefined ? a[2] : a[3]);
                top.children.push(el);
                if (!m[5]) stack.push(el);
            }
        } else if (m[6] !== undefined) {
            top.text += decode(m[6]);
        }
    }
    if (stack.length !== 1) throw new Error(`XML: unclosed <${stack[stack.length - 1].tag}>`);
    return root;
}

const xmlEscape = s => String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');

export default { parseXml, xmlEscape };
