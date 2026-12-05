'use strict';
import C from './constants.js';
import U from './blockutil.js';

function resugarTarget(target, ctx) {
    const blocks = target.blocks || (target.blocks = {});
    const allIds = () => Object.keys(blocks).filter(id => U.isBlock(blocks[id]));
    const hasStackField = f => !!(f && f.LIST && f.LIST[1] === C.STACK_ID);
    const isStopHere = b => !!b && b.opcode === 'control_stop' && !!b.fields && !!b.fields.STOP_OPTION &&
        b.fields.STOP_OPTION[0] === 'this script' && !b.next;

    const R = new Set();
    for (const id of allIds()) {
        const b = blocks[id];
        if (!b) continue;
        if (b.opcode !== 'data_addtolist' || !hasStackField(b.fields) || !b.next || !isStopHere(blocks[b.next])) continue;
        const proc = U.enclosingProc(blocks, id);
        if (!proc) continue;
        R.add(proc);
        delete blocks[b.next];
        b.opcode = C.ADDON_RETURN;
        b.inputs = { VALUE: (b.inputs && b.inputs.ITEM) || [1, [10, '']] };
        b.fields = {};
        b.next = null;
    }

    for (const id of allIds()) {
        const def = blocks[id];
        if (!def) continue;
        if (def.opcode !== 'procedures_definition' || !def.next) continue;
        const last = U.lastInChain(blocks, def.next);
        const b = blocks[last];
        const item = b.inputs && b.inputs.ITEM;
        const emptyLiteral = item && item[0] === 1 && Array.isArray(item[1]) && item[1][1] === '';
        if (b.opcode === 'data_addtolist' && hasStackField(b.fields) && emptyLiteral) {
            R.add(U.proccodeOf(blocks, def));
            U.cutOut(blocks, last, last);
            U.deleteTree(blocks, last);
        }
    }

    const readTmp = x => (Array.isArray(x) && x[0] === 12 && typeof x[1] === 'string' &&
        x[1].startsWith(C.TEMP_PREFIX) ? x[1] : null);
    const tmpFromBlock = c => (c.opcode === 'data_variable' && c.fields && c.fields.VARIABLE &&
        c.fields.VARIABLE[0].startsWith(C.TEMP_PREFIX) ? c.fields.VARIABLE[0] : null);
    const tmpFromInput = inp => {
        if (!Array.isArray(inp)) return null;
        const p = readTmp(inp[1]);
        if (p) return p;
        const cid = U.blockInSlot(inp);
        return cid && U.isBlock(blocks[cid]) ? tmpFromBlock(blocks[cid]) : null;
    };
    const boolTmp = c => {
        if (c.opcode !== 'operator_equals' || !c.inputs) return null;
        const o2 = c.inputs.OPERAND2;
        if (!o2 || o2[0] !== 1 || !Array.isArray(o2[1]) || o2[1][1] !== 'true') return null;
        return tmpFromInput(c.inputs.OPERAND1);
    };

    const deletesLastItem = d => {
        if (!d || d.opcode !== 'data_deleteoflist' || !hasStackField(d.fields)) return false;
        const lid = U.blockInSlot(d.inputs && d.inputs.INDEX);
        const l = lid && blocks[lid];
        return !!l && l.opcode === 'data_lengthoflist' && hasStackField(l.fields);
    };
    const isReporterCall = b => b.opcode === 'procedures_call' && !!b.mutation && R.has(b.mutation.proccode);

    function matchPop(b) {
        if (!b || b.opcode !== 'data_setvariableto') return null;
        const v = b.fields && b.fields.VARIABLE;
        if (!v || !String(v[0]).startsWith(C.TEMP_PREFIX)) return null;
        const iid = U.blockInSlot(b.inputs && b.inputs.VALUE);
        const it = iid && blocks[iid];
        if (!it || it.opcode !== 'data_itemoflist' || !hasStackField(it.fields)) return null;
        const delId = b.next && deletesLastItem(blocks[b.next]) ? b.next : null;
        if (!delId) return null;
        return { tmp: v[0], delId };
    }

    function findTmpRefs(rootId, out) {
        const r = blocks[rootId];
        for (const name of Object.keys(r.inputs || {})) {
            if (U.isSubstack(name)) continue;
            const inp = r.inputs[name];
            const cid = U.blockInSlot(inp);
            const c = cid && blocks[cid];
            const direct = readTmp(inp[1]);
            if (direct) {
                out.push({ ownerId: rootId, name, tmp: direct, kind: 'prim' });
            } else if (U.isBlock(c) && tmpFromBlock(c)) {
                out.push({ ownerId: rootId, name, tmp: tmpFromBlock(c), kind: 'blk', childId: cid });
            } else if (U.isBlock(c) && boolTmp(c)) {
                out.push({ ownerId: rootId, name, tmp: boolTmp(c), kind: 'wrap', childId: cid });
            } else if (U.isBlock(c)) {
                findTmpRefs(cid, out);
            }
        }
        return out;
    }

    function tryFold(sId, seq) {
        const S = blocks[sId];

        const open = [];
        const paired = new Set();
        const callOf = {};
        for (let i = 0; i < seq.length; i++) {
            const it = seq[i];
            if (it.kind === 'call') {
                open.push(i);
            } else {
                if (!open.length || callOf[it.tmp]) return false;
                const ci = open.pop();
                callOf[it.tmp] = seq[ci].id;
                paired.add(ci);
                paired.add(i);
            }
        }
        let k = 0;
        while (k < seq.length && !paired.has(k)) k++;
        for (let i = k; i < seq.length; i++) if (!paired.has(i)) return false;
        if (k === seq.length) return false;
        const grp = seq.slice(k);
        const ids = [];
        for (const it of grp) {
            if (it.kind === 'call') ids.push(it.id);
            else ids.push(it.setId, it.delId);
        }
        const callIds = grp.filter(it => it.kind === 'call').map(it => it.id);

        const refs = [];
        for (const root of [sId, ...callIds]) findTmpRefs(root, refs);
        const counts = {};
        for (const r of refs) {
            if (!callOf[r.tmp]) return false;
            counts[r.tmp] = (counts[r.tmp] || 0) + 1;
        }
        for (const tmp of Object.keys(callOf)) if (counts[tmp] !== 1) return false;

        let tail = null;
        if (S.opcode === 'control_repeat_until') {
            const first = S.inputs.SUBSTACK && U.blockInSlot(S.inputs.SUBSTACK);
            if (!first) return false;
            const chain = U.chainBlocks(blocks, first);
            if (!U.isCapBlock(blocks[chain[chain.length - 1]])) {
                if (chain.length < ids.length) return false;
                const t = chain.slice(chain.length - ids.length);
                for (let i = 0; i < ids.length; i++) {
                    if (U.shape(blocks, t[i]) !== U.shape(blocks, ids[i])) return false;
                }
                tail = t;
            }
        }

        if (tail) {
            U.cutOut(blocks, tail[0], tail[tail.length - 1]);
            tail.forEach(id => U.deleteTree(blocks, id));
        }
        U.cutOut(blocks, ids[0], ids[ids.length - 1]);
        for (const it of grp) {
            if (it.kind === 'pop') {
                U.deleteTree(blocks, it.setId);
                U.deleteTree(blocks, it.delId);
            }
        }
        for (const id of callIds) {
            const c = blocks[id];
            c.next = null;
            c.topLevel = false;
            delete c.x;
            delete c.y;
        }
        for (const r of refs) {
            const callId = callOf[r.tmp];
            const owner = blocks[r.ownerId];
            const old = owner.inputs[r.name];
            if (r.kind === 'wrap') {
                owner.inputs[r.name] = [2, callId];
                U.deleteTree(blocks, r.childId);
            } else {
                owner.inputs[r.name] = [3, callId, old.length >= 3 ? old[2] : [10, '']];
                if (r.kind === 'blk') U.deleteTree(blocks, r.childId);
            }
            blocks[callId].parent = r.ownerId;
        }
        return true;
    }

    function stripPopPair(callId, popItem) {
        if (!popItem || popItem.kind !== 'pop' || popItem.tmp !== C.TEMP_PREFIX + callId) return false;
        U.cutOut(blocks, popItem.setId, popItem.delId);
        U.deleteTree(blocks, popItem.setId);
        U.deleteTree(blocks, popItem.delId);
        return true;
    }

    function foldOrStrip(targetId, seq) {
        while (seq.length) {
            if (tryFold(targetId, seq)) return;
            if (seq.length >= 2 && seq[0].kind === 'call' && seq[1].kind === 'pop' &&
                stripPopPair(seq[0].id, seq[1])) {
                seq.splice(0, 2);
                continue;
            }
            break;
        }
        for (let i = 0; i + 1 < seq.length; i++) {
            if (seq[i].kind === 'call' && seq[i + 1].kind === 'pop' &&
                stripPopPair(seq[i].id, seq[i + 1])) {
                i++;
            }
        }
    }

    function processChain(firstId) {
        let cur = firstId;
        let seq = [];
        while (cur) {
            const b = blocks[cur];

            const discard = isReporterCall(b) && deletesLastItem(blocks[b.next]);
            if (isReporterCall(b) && !discard) {
                seq.push({ kind: 'call', id: cur });
                cur = b.next;
                continue;
            }
            if (seq.length) {
                const pop = matchPop(b);
                if (pop) {
                    seq.push({ kind: 'pop', setId: cur, delId: pop.delId, tmp: pop.tmp });
                    cur = blocks[pop.delId].next;
                    continue;
                }
                foldOrStrip(cur, seq);
                seq = [];
            }
            if (discard) {
                const d = b.next;
                U.cutOut(blocks, d, d);
                U.deleteTree(blocks, d);
            }

            for (const name of Object.keys(b.inputs || {})) {
                if (!U.isSubstack(name)) continue;
                const f = U.blockInSlot(b.inputs[name]);
                if (f) processChain(f);
            }
            cur = b.next;
        }

        if (seq.length >= 2) {
            const lastCall = seq[seq.length - 2];
            const lastPop = seq[seq.length - 1];
            if (lastCall.kind === 'call' && lastPop.kind === 'pop' &&
                lastPop.tmp === C.TEMP_PREFIX + lastCall.id && !blocks[lastPop.delId].next) {
                if (seq.length > 2) foldOrStrip(lastCall.id, seq.slice(0, -2));
                stripPopPair(lastCall.id, lastPop);
                if (blocks[lastCall.id].topLevel && !blocks[lastCall.id].next &&
                    ctx && ctx.standaloneReporters) {
                    ctx.standaloneReporters.add(lastCall.id);
                }
            }
        }
    }

    for (const id of allIds().filter(i => blocks[i].topLevel)) processChain(id);
}

function dropUnusedHiddenVars(project) {
    const used = new Set();
    const addPrim = x => {
        if (Array.isArray(x) && (x[0] === 12 || x[0] === 13)) used.add(x[2]);
    };
    for (const t of project.targets) {
        for (const b of Object.values(t.blocks || {})) {
            if (Array.isArray(b)) {
                addPrim(b);
                continue;
            }
            for (const f of Object.values(b.fields || {})) if (Array.isArray(f) && f[1]) used.add(f[1]);
            for (const inp of Object.values(b.inputs || {})) inp.slice(1).forEach(addPrim);
        }
    }
    for (const t of project.targets) {
        for (const store of [t.variables, t.lists]) {
            for (const id of Object.keys(store || {})) {
                if (id.startsWith(C.PREFIX) && !used.has(id)) delete store[id];
            }
        }
    }
}

export default { resugarTarget, dropUnusedHiddenVars };