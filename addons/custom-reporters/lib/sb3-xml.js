import _xml_mini1 from './xml-mini.js';
const { parseXml, xmlEscape } = _xml_mini1;

const PRIMITIVES = {
    math_number: [4, 'NUM'],
    math_positive_number: [5, 'NUM'],
    math_whole_number: [6, 'NUM'],
    math_integer: [7, 'NUM'],
    math_angle: [8, 'NUM'],
    colour_picker: [9, 'COLOUR'],
    text: [10, 'TEXT'],
    event_broadcast_menu: [11, 'BROADCAST_OPTION'],
    data_variable: [12, 'VARIABLE'],
    data_listcontents: [13, 'LIST']
};
const BY_CONSTANT = {};
for (const [opcode, [k, field]] of Object.entries(PRIMITIVES)) BY_CONSTANT[k] = { opcode, field };
const VAR_TYPES = { BROADCAST_OPTION: 'broadcast_msg', VARIABLE: '', LIST: 'list' };

function mutationFromEl(el) {
    const m = { tagName: 'mutation', children: [] };
    for (const [k, v] of Object.entries(el.attrs)) if (k !== 'xmlns') m[k] = v;
    for (const c of el.children) if (c.tag === 'mutation') m.children.push(mutationFromEl(c));
    return m;
}

function xmlToSb3Blocks(xmlText) {
    const root = parseXml(xmlText);
    const xmlEl = root.children.find(c => c.tag === 'xml') || root;
    const full = {};

    const walk = (el, parentId, isTop) => {
        const id = el.attrs.id;
        if (!id) throw new Error(`Block <${el.tag} type="${el.attrs.type}"> has no id`);
        const b = {
            opcode: el.attrs.type, next: null, parent: parentId, inputs: {}, fields: {},
            shadow: el.tag === 'shadow', topLevel: isTop && el.tag === 'block'
        };
        if (b.topLevel) {
            b.x = Math.round(Number(el.attrs.x) || 0);
            b.y = Math.round(Number(el.attrs.y) || 0);
        }
        full[id] = b;
        for (const c of el.children) {
            switch (c.tag) {
                case 'mutation':
                    b.mutation = mutationFromEl(c);
                    break;
                case 'comment':
                    b.comment = `${id}_comment`;
                    break;
                case 'field': {
                    const f = [c.text];
                    if (c.attrs.id) f.push(c.attrs.id);
                    b.fields[c.attrs.name] = f;
                    break;
                }
                case 'value': {
                    let blockId = null;
                    let shadowId = null;
                    for (const k of c.children) {
                        if (k.tag === 'shadow') shadowId = walk(k, id, false);
                        else if (k.tag === 'block') blockId = walk(k, id, false);
                    }
                    if (blockId && shadowId) b.inputs[c.attrs.name] = [3, blockId, shadowId];
                    else if (blockId) b.inputs[c.attrs.name] = [2, blockId];
                    else if (shadowId) b.inputs[c.attrs.name] = [1, shadowId];
                    break;
                }
                case 'statement': {
                    const first = c.children.find(k => k.tag === 'block' || k.tag === 'shadow');
                    if (first) b.inputs[c.attrs.name] = [2, walk(first, id, false)];
                    break;
                }
                case 'next': {
                    const nxt = c.children.find(k => k.tag === 'block');
                    if (nxt) b.next = walk(nxt, id, false);
                    break;
                }
                default:
                    break;
            }
        }
        return id;
    };

    for (const el of xmlEl.children) if (el.tag === 'block') walk(el, null, true);
    return inlinePrimitives(full);
}

// scratch-vm normally does this in a second pass
function inlinePrimitives(full) {
    const out = {};
    for (const [id, b] of Object.entries(full)) {
        const prim = PRIMITIVES[b.opcode];
        if (prim) {
            const [k, fieldName] = prim;
            const f = b.fields[fieldName] || [''];
            const arr = [k, f[0]];
            if (k === 11) {
                arr.push(f[1]);
            } else if (k === 12 || k === 13) {
                arr.push(f[1]);
                if (b.topLevel) arr.push(b.x || 0, b.y || 0);
            }
            out[id] = arr;
        } else {
            out[id] = b;
        }
    }
    for (const b of Object.values(out)) {
        if (Array.isArray(b)) continue;
        for (const inp of Object.values(b.inputs)) {
            for (let i = 1; i < inp.length; i++) {
                if (typeof inp[i] === 'string' && Array.isArray(out[inp[i]])) {
                    const arr = out[inp[i]];
                    delete out[inp[i]];
                    inp[i] = arr;
                }
            }
        }
    }
    for (const [id, b] of Object.entries(out)) {
        if (Array.isArray(b) && b[0] !== 12 && b[0] !== 13) delete out[id];
    }
    return out;
}

function toVmBlocks(sb3Blocks) {
    const src = JSON.parse(JSON.stringify(sb3Blocks));
    const out = {};

    const makePrim = (desc, ownerId, isShadow, newId) => {
        const spec = BY_CONSTANT[desc[0]];
        if (!spec) throw new Error(`Unknown primitive ${JSON.stringify(desc)}`);
        const field = { name: spec.field, value: desc[1] };
        if (desc[0] === 11 || desc[0] === 12 || desc[0] === 13) {
            field.id = desc[2];
            field.variableType = VAR_TYPES[spec.field];
        }
        const b = {
            id: newId, opcode: spec.opcode, next: null, parent: ownerId, shadow: isShadow,
            topLevel: false, inputs: {}, fields: { [spec.field]: field }
        };
        if (desc.length > 3) {
            b.topLevel = true;
            b.x = desc[3];
            b.y = desc[4];
        }
        out[newId] = b;
        return newId;
    };
    const resolveInput = (desc, ownerId, inputName, isShadow) => {
        if (!Array.isArray(desc)) return desc;
        return makePrim(desc, ownerId, isShadow, `${ownerId}::${inputName}::${isShadow ? 's' : 'b'}`);
    };

    for (const [id, b] of Object.entries(src)) {
        if (Array.isArray(b)) {
            makePrim(b, null, false, id); // top-level variable / list getter keeps its own id
            continue;
        }
        const inputs = {};
        for (const [name, inp] of Object.entries(b.inputs || {})) {
            let block = null;
            let shadow = null;
            if (inp[0] === 1) {
                block = shadow = resolveInput(inp[1], id, name, true);
            } else if (inp[0] === 2) {
                block = resolveInput(inp[1], id, name, false);
            } else {
                block = resolveInput(inp[1], id, name, false);
                shadow = resolveInput(inp[2], id, name, true);
            }
            inputs[name] = { name, block, shadow };
        }
        const fields = {};
        for (const [name, f] of Object.entries(b.fields || {})) {
            fields[name] = { name, value: f[0] };
            if (f.length > 1) fields[name].id = f[1];
            if (name in VAR_TYPES) fields[name].variableType = VAR_TYPES[name];
        }
        const ib = {
            id, opcode: b.opcode, next: b.next, parent: b.parent, shadow: !!b.shadow,
            topLevel: !!b.topLevel && !b.shadow, inputs, fields
        };
        if (ib.topLevel) {
            ib.x = b.x || 0;
            ib.y = b.y || 0;
        }
        if (b.mutation) ib.mutation = b.mutation;
        if (b.comment) ib.comment = b.comment;
        out[id] = ib;
    }
    const scripts = Object.keys(out).filter(id => out[id].topLevel && !out[id].shadow);
    return { blocks: out, scripts };
}

function mutationToXML(m) {
    let s = `<${m.tagName}`;
    for (const prop of Object.keys(m)) {
        if (prop === 'children' || prop === 'tagName') continue;
        let v = typeof m[prop] === 'string' ? xmlEscape(m[prop]) : m[prop];
        if (prop === 'blockInfo') v = xmlEscape(JSON.stringify(m[prop]));
        s += ` ${prop}="${v}"`;
    }
    s += '>';
    for (const c of m.children || []) s += mutationToXML(c);
    return `${s}</${m.tagName}>`;
}

function toBlockXml({ blocks, scripts }, comments) {
    const one = id => {
        const block = blocks[id];
        if (!block) return '';
        const tag = block.shadow ? 'shadow' : 'block';
        let s = `<${tag} id="${block.id}" type="${block.opcode}"${block.topLevel ? ` x="${block.x}" y="${block.y}"` : ''}>`;
        if (block.comment && comments && comments[block.comment] && comments[block.comment].toXML) {
            s += comments[block.comment].toXML();
        }
        if (block.mutation) s += mutationToXML(block.mutation);
        for (const name of Object.keys(block.inputs)) {
            const inp = block.inputs[name];
            if (inp.block || inp.shadow) {
                s += `<value name="${inp.name}">`;
                if (inp.block) s += one(inp.block);
                if (inp.shadow && inp.shadow !== inp.block) s += one(inp.shadow);
                s += '</value>';
            }
        }
        for (const name of Object.keys(block.fields)) {
            const f = block.fields[name];
            s += `<field name="${f.name}"`;
            if (f.id) s += ` id="${f.id}"`;
            if (typeof f.variableType === 'string') s += ` variabletype="${f.variableType}"`;
            const v = typeof f.value === 'string' ? xmlEscape(f.value) : f.value;
            s += `>${v}</field>`;
        }
        if (block.next) s += `<next>${one(block.next)}</next>`;
        return `${s}</${tag}>`;
    };
    return scripts.map(one).join('');
}

const blocksToXml = (sb3Blocks, comments) => toBlockXml(toVmBlocks(sb3Blocks), comments);

export default { xmlToSb3Blocks, toVmBlocks, toBlockXml, blocksToXml, mutationToXML, PRIMITIVES };