'use strict';
import C from './constants.js';

const isBlock = b => !!b && typeof b === 'object' && !Array.isArray(b);
const isSubstack = name => /^SUBSTACK\d*$/.test(name);

const inputIds = input => (Array.isArray(input) ? input.slice(1).filter(v => typeof v === 'string') : []);
const blockInSlot = input => (Array.isArray(input) && typeof input[1] === 'string' ? input[1] : null);

const stackListField = () => ({ LIST: [C.STACK_NAME, C.STACK_ID] });

function mkBlock(opcode, extra) {
    return Object.assign(
        { opcode, next: null, parent: null, inputs: {}, fields: {}, shadow: false, topLevel: false },
        extra
    );
}

function mkEmptyPush() {
    return mkBlock('data_addtolist', {
        fields: stackListField(),
        inputs: { ITEM: [1, [10, '']] }
    });
}

function proccodeOf(blocks, def) {
    const proto = blocks[blockInSlot(def.inputs && def.inputs.custom_block)];
    return proto && proto.mutation ? proto.mutation.proccode : null;
}

function enclosingProc(blocks, id) {
    let cur = id;
    while (cur && blocks[cur].parent) cur = blocks[cur].parent;
    const top = blocks[cur];
    return top && top.opcode === 'procedures_definition' ? proccodeOf(blocks, top) : null;
}

const paramTypes = code => (String(code).match(/%[sb]/g) || []).map(s => s[1]);

function lastInChain(blocks, first) {
    let cur = first;
    while (blocks[cur].next) cur = blocks[cur].next;
    return cur;
}

function chainBlocks(blocks, first) {
    const out = [];
    for (let cur = first; cur; cur = blocks[cur].next) out.push(cur);
    return out;
}

function isCapBlock(b) {
    if (!isBlock(b)) return false;
    switch (b.opcode) {
        case C.ADDON_RETURN:
        case 'control_forever':
        case 'control_delete_this_clone':
            return true;
        case 'control_stop': {
            const o = b.fields && b.fields.STOP_OPTION && b.fields.STOP_OPTION[0];
            return o === 'all' || o === 'this script';
        }
        default:
            return false;
    }
}

function linkUp(blocks, ids) {
    ids.forEach((id, i) => {
        const b = blocks[id];
        b.next = i + 1 < ids.length ? ids[i + 1] : null;
        b.parent = i > 0 ? ids[i - 1] : null;
        b.topLevel = false;
    });
    return { first: ids[0], last: ids[ids.length - 1] };
}

function insertBefore(blocks, targetId, first, last) {
    const t = blocks[targetId];
    const f = blocks[first];
    if (t.topLevel || !t.parent) {
        f.topLevel = true;
        f.parent = null;
        f.x = t.x;
        f.y = t.y;
        t.topLevel = false;
        delete t.x;
        delete t.y;
    } else {
        const p = blocks[t.parent];
        if (p.next === targetId) {
            p.next = first;
        } else {
            const name = Object.keys(p.inputs || {}).find(k => isSubstack(k) && p.inputs[k][1] === targetId);
            if (!name) throw new Error(`insertBefore: ${targetId} not found in parent ${t.parent}`);
            p.inputs[name][1] = first;
        }
        f.parent = t.parent;
        f.topLevel = false;
    }
    blocks[last].next = targetId;
    t.parent = last;
}

function insertAfter(blocks, afterId, first, last) {
    const a = blocks[afterId];
    const oldNext = a.next;
    a.next = first;
    blocks[first].parent = afterId;
    blocks[first].topLevel = false;
    blocks[last].next = oldNext;
    if (oldNext) blocks[oldNext].parent = last;
}

function cutOut(blocks, first, last) {
    const f = blocks[first];
    const l = blocks[last];
    const after = l.next;
    if (f.topLevel || !f.parent) {
        if (after) {
            const a = blocks[after];
            a.topLevel = true;
            a.parent = null;
            a.x = f.x;
            a.y = f.y;
        }
    } else {
        const p = blocks[f.parent];
        if (p.next === first) {
            p.next = after;
        } else {
            const name = Object.keys(p.inputs || {}).find(k => isSubstack(k) && p.inputs[k][1] === first);
            if (!name) throw new Error(`cutOut: ${first} not found in parent ${f.parent}`);
            if (after) p.inputs[name][1] = after;
            else delete p.inputs[name];
        }
        if (after) blocks[after].parent = f.parent;
    }
    f.parent = null;
    f.topLevel = false;
    l.next = null;
}

function deleteTree(blocks, id) {
    const b = blocks[id];
    if (isBlock(b)) {
        for (const inp of Object.values(b.inputs || {})) {
            for (const child of inputIds(inp)) if (blocks[child]) deleteTree(blocks, child);
        }
    }
    delete blocks[id];
}

function copyTree(blocks, id, suffix) {
    const copy = JSON.parse(JSON.stringify(blocks[id]));
    const newId = id + suffix;
    copy.next = null;
    copy.parent = null;
    copy.topLevel = false;
    delete copy.x;
    delete copy.y;
    delete copy.comment;
    blocks[newId] = copy;
    const seen = new Set();
    for (const inp of Object.values(copy.inputs || {})) {
        for (let i = 1; i < inp.length; i++) {
            if (inp[i] && typeof inp[i] === 'object' && inp[i][0] === 3 && seen.has(inp[i][1])) continue;
            if (typeof inp[i] === 'string' && blocks[inp[i]]) {
                const childNew = copyTree(blocks, inp[i], suffix);
                blocks[childNew].parent = newId;
                inp[i] = childNew;
            }
            seen.add(inp[i]);
        }
    }
    return newId;
}

function shape(blocks, id) {
    const b = blocks[id];
    if (!isBlock(b)) return JSON.stringify(b === undefined ? null : b);
    const inputs = {};
    for (const k of Object.keys(b.inputs || {})) {
        inputs[k] = b.inputs[k].map((v, i) => (i > 0 && typeof v === 'string' ? shape(blocks, v) : v));
    }
    return JSON.stringify({
        o: b.opcode,
        f: b.fields,
        m: b.mutation ? { p: b.mutation.proccode, a: b.mutation.argumentids } : null,
        i: inputs
    });
}

export default {
    isBlock, isSubstack, inputIds, blockInSlot, stackListField, mkBlock, mkEmptyPush,
    proccodeOf, enclosingProc, paramTypes,
    lastInChain, chainBlocks, isCapBlock, linkUp,
    insertBefore, insertAfter, cutOut, deleteTree, copyTree, shape
};