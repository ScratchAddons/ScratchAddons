'use strict';
import C from './constants.js';
import U from './blockutil.js';

const BOOLEAN_INPUTS = {
    control_if: ['CONDITION'],
    control_if_else: ['CONDITION'],
    control_repeat_until: ['CONDITION'],
    control_wait_until: ['CONDITION'],
    operator_and: ['OPERAND1', 'OPERAND2'],
    operator_or: ['OPERAND1', 'OPERAND2'],
    operator_not: ['OPERAND']
};
const HAT_RE = /^(event_when|control_start_as_clone|procedures_definition)/;
const LOOSE_REPORTER_RE = /^(operator_|data_(itemoflist|itemnumoflist|listcontainsitem|lengthoflist)|sensing_(?!askandwait|resettimer|setdragmode))/;

function slotIsBool(blocks, ownerId, name) {
    const o = blocks[ownerId];
    if (BOOLEAN_INPUTS[o.opcode]) return BOOLEAN_INPUTS[o.opcode].includes(name);
    if (o.opcode === 'procedures_call' && o.mutation) {
        const ids = JSON.parse(o.mutation.argumentids || '[]');
        const types = U.paramTypes(o.mutation.proccode);
        const i = ids.indexOf(name);
        return i >= 0 && types[i] === 'b';
    }
    return false;
}

// set [tmp] to (item (length of stack) of stack) ; delete (length of stack) of stack
function mkPopGroup(blocks, callId, suffix) {
    const tmp = C.TEMP_PREFIX + callId;
    const setId = `${callId}::set${suffix}`;
    const itemId = `${callId}::item${suffix}`;
    const lenId = `${callId}::len${suffix}`;
    const delId = `${callId}::del${suffix}`;
    const dlenId = `${callId}::dlen${suffix}`;
    blocks[setId] = U.mkBlock('data_setvariableto', {
        inputs: { VALUE: [3, itemId, [10, '0']] }, fields: { VARIABLE: [tmp, tmp] }
    });
    blocks[itemId] = U.mkBlock('data_itemoflist', {
        parent: setId, inputs: { INDEX: [3, lenId, [7, '1']] }, fields: U.stackListField()
    });
    blocks[lenId] = U.mkBlock('data_lengthoflist', { parent: itemId, fields: U.stackListField() });
    blocks[delId] = U.mkBlock('data_deleteoflist', {
        inputs: { INDEX: [3, dlenId, [7, '1']] }, fields: U.stackListField()
    });
    blocks[dlenId] = U.mkBlock('data_lengthoflist', { parent: delId, fields: U.stackListField() });
    return [setId, delId];
}

function mkDiscardGroup(blocks, siteId) {
    const delId = `${siteId}::discard`;
    const lenId = `${siteId}::discardlen`;
    blocks[delId] = U.mkBlock('data_deleteoflist', {
        inputs: { INDEX: [3, lenId, [7, '1']] }, fields: U.stackListField()
    });
    blocks[lenId] = U.mkBlock('data_lengthoflist', { parent: delId, fields: U.stackListField() });
    return delId;
}

function desugarTarget(target, ctx) {
    const blocks = target.blocks || (target.blocks = {});
    const allIds = () => Object.keys(blocks).filter(id => U.isBlock(blocks[id]));
    const where = `target "${target.name}"`;

    for (const id of allIds()) {
        const m = blocks[id].mutation;
        if (m && 'addonreporter' in m) delete m.addonreporter;
    }

    // procs that are reporters: either they contain a return, or some call
    // to them sits in a value slot
    const returnIds = allIds().filter(id => blocks[id].opcode === C.ADDON_RETURN);
    // R: proccodes of reporter procedures. For (2), callers see "" until a
    // return is added, so editing returns never changes call-site shape.
    const R = new Set();
    for (const id of returnIds) {
        const proc = U.enclosingProc(blocks, id);
        if (proc) R.add(proc);
        else ctx.warnings.push(`${where}: return block outside a procedure was turned into "stop this script"`);
    }
    for (const id of allIds()) {
        for (const [name, inp] of Object.entries(blocks[id].inputs || {})) {
            if (U.isSubstack(name)) continue;
            for (const ref of U.inputIds(inp)) {
                const c = blocks[ref];
                if (U.isBlock(c) && c.opcode === 'procedures_call' && c.mutation && c.mutation.proccode) {
                    R.add(c.mutation.proccode);
                }
            }
        }
    }
    if (R.size) ctx.usesStack = true;

    // stop this script inside a reporter: still push ""
    for (const id of allIds()) {
        const b = blocks[id];
        const opt = b.opcode === 'control_stop' && b.fields.STOP_OPTION && b.fields.STOP_OPTION[0];
        if (opt === 'this script') {
            const proc = U.enclosingProc(blocks, id);
            if (proc && R.has(proc)) {
                const pid = `${id}::pre`;
                blocks[pid] = U.mkEmptyPush();
                U.insertBefore(blocks, id, pid, pid);
            }
        }
    }

    for (const id of allIds()) {
        const b = blocks[id];
        if (b.opcode !== 'procedures_definition' || !R.has(U.proccodeOf(blocks, b))) continue;
        const pid = `${id}::implicit`;
        if (!b.next) {
            blocks[pid] = U.mkEmptyPush();
            U.insertAfter(blocks, id, pid, pid);
        } else {
            const last = U.lastInChain(blocks, b.next);
            if (!U.isCapBlock(blocks[last])) {
                blocks[pid] = U.mkEmptyPush();
                U.insertAfter(blocks, last, pid, pid);
            }
        }
    }

    // return (x)  =>  add (x) to stack ; stop this script
    for (const id of returnIds) {
        const b = blocks[id];
        const stopFields = () => ({ STOP_OPTION: ['this script', null] });
        const stopMutation = () => ({ tagName: 'mutation', children: [], hasnext: 'false' });
        if (!U.enclosingProc(blocks, id)) {
            for (const inp of Object.values(b.inputs || {})) {
                for (const child of U.inputIds(inp)) if (blocks[child]) U.deleteTree(blocks, child);
            }
            b.opcode = 'control_stop';
            b.inputs = {};
            b.fields = stopFields();
            b.mutation = stopMutation();
            continue;
        }
        b.opcode = 'data_addtolist';
        b.inputs = { ITEM: (b.inputs && b.inputs.VALUE) || [1, [10, '']] };
        b.fields = U.stackListField();
        const stopId = `${id}::stop`;
        blocks[stopId] = U.mkBlock('control_stop', { parent: id, fields: stopFields(), mutation: stopMutation() });
        b.next = stopId;
    }

    // hoist reporter calls out of input slots
    const referenced = new Set();
    for (const id of allIds()) {
        for (const [name, inp] of Object.entries(blocks[id].inputs || {})) {
            if (!U.isSubstack(name)) U.inputIds(inp).forEach(r => referenced.add(r));
        }
    }
    const stmts = allIds().filter(id => !blocks[id].shadow && !referenced.has(id));

    function hoist(nodeId, ops) {
        const pending = [];
        const visit = ownerId => {
            const owner = blocks[ownerId];
            for (const name of Object.keys(owner.inputs || {})) {
                if (U.isSubstack(name)) continue;
                const childId = U.blockInSlot(owner.inputs[name]);
                const child = childId && blocks[childId];
                if (!U.isBlock(child)) continue;
                if (child.opcode === 'procedures_call') {
                    const code = child.mutation && child.mutation.proccode;
                    if (!R.has(code)) {
                        throw new Error(`${where}: "${code}" is used as a reporter but has no return in it`);
                    }
                    hoist(childId, ops);
                    ops.push({ type: 'call', id: childId });
                    pending.push({ callId: childId, ownerId, name, boolean: slotIsBool(blocks, ownerId, name) });
                } else {
                    visit(childId);
                }
            }
        };
        visit(nodeId);
        for (const p of pending.slice().reverse()) {
            ops.push({ type: 'pop', callId: p.callId });
            swapInTmp(p);
        }
    }

    function swapInTmp(p) {
        const tmp = C.TEMP_PREFIX + p.callId;
        ctx.tmpVars.add(tmp);
        const owner = blocks[p.ownerId];
        const old = owner.inputs[p.name];
        if (p.boolean) {
            const wid = `${p.callId}::bool`;
            blocks[wid] = U.mkBlock('operator_equals', {
                parent: p.ownerId,
                inputs: { OPERAND1: [3, [12, tmp, tmp], [10, '']], OPERAND2: [1, [10, 'true']] }
            });
            owner.inputs[p.name] = [2, wid];
        } else {
            owner.inputs[p.name] = [3, [12, tmp, tmp], old.length >= 3 ? old[2] : [10, '']];
        }
    }

    function assembleGroup(ops, suffix) {
        const ids = [];
        for (const op of ops) {
            if (op.type === 'call') ids.push(suffix ? U.copyTree(blocks, op.id, suffix) : op.id);
            else ids.push(...mkPopGroup(blocks, op.callId, suffix));
        }
        return U.linkUp(blocks, ids);
    }

    for (const sid of stmts) {
        const S = blocks[sid];
        const ops = [];
        hoist(sid, ops);

        if (ops.length) {
            ctx.usesStack = true;
            if (HAT_RE.test(S.opcode)) {
                throw new Error(`${where}: reporter calls are not supported inside "${S.opcode}" inputs`);
            }
            // if (S.opcode === 'control_wait_until') return; // might just skip, later
            if (S.opcode === 'control_wait_until') {
                throw new Error(`${where}: reporter calls inside "wait until" are not supported yet (TODO)`);
            }
            if (S.topLevel && LOOSE_REPORTER_RE.test(S.opcode)) {
                throw new Error(`${where}: loose reporter "${S.opcode}" containing reporter calls is not supported`);
            }

            let needTail = false;
            if (S.opcode === 'control_repeat_until') {
                const first = S.inputs.SUBSTACK && U.blockInSlot(S.inputs.SUBSTACK);
                needTail = !first || !U.isCapBlock(blocks[U.lastInChain(blocks, first)]);
            }
            // clone the group for the loop tail first, while the original calls are still intact
            const tail = needTail ? assembleGroup(ops, '::tail') : null;
            const g = assembleGroup(ops, '');
            U.insertBefore(blocks, sid, g.first, g.last);
            if (tail) {
                const first = S.inputs.SUBSTACK && U.blockInSlot(S.inputs.SUBSTACK);
                if (!first) {
                    S.inputs.SUBSTACK = [2, tail.first];
                    blocks[tail.first].parent = sid;
                } else {
                    U.insertAfter(blocks, U.lastInChain(blocks, first), tail.first, tail.last);
                }
            }
        }

        const isStandaloneReporter = S.topLevel && !referenced.has(sid) &&
            S.opcode === 'procedures_call' && S.mutation && R.has(S.mutation.proccode);
        const isStmtReporterCall = !referenced.has(sid) &&
            S.opcode === 'procedures_call' && S.mutation && R.has(S.mutation.proccode);
        if (isStmtReporterCall || isStandaloneReporter) {
            ctx.usesStack = true;
            ctx.tmpVars.add(C.TEMP_PREFIX + sid);
            const pop = mkPopGroup(blocks, sid, '');
            U.linkUp(blocks, pop);
            U.insertAfter(blocks, sid, pop[0], pop[1]);
        }
    }
}

export default { desugarTarget };