'use strict';
import core from './index.js';

const C = core.constants;
const escRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const hiddenVarRe = new RegExp(
    `<variable\\b[^>]*\\bid="${escRe(C.PREFIX)}[^"]*"[^>]*>[^<]*</variable>`, 'g'
);

function stripHiddenVars(xml) {
    return xml.replace(hiddenVarRe, '');
}

function usesAddon(vm) {
    const stage = vm.runtime.getTargetForStage();
    return !!(stage && stage.variables && stage.variables[C.STACK_ID]);
}

function sugarWorkspaceXml(vm, xml) {
    let out = stripHiddenVars(xml);
    const target = vm.editingTarget;
    if (!target || !usesAddon(vm)) return out;

    const original = target.blocks.toXML(target.comments);
    if (!original) return out;
    const at = out.lastIndexOf(original);
    if (at < 0) throw new Error('could not find the block XML inside the workspaceUpdate payload');

    const sb3 = JSON.parse(vm.toJSON(target.id)).blocks;
    const view = core.resugarBlocks(sb3);
    const viewXml = core.blocksToXml(view, target.comments);
    out = out.slice(0, at) + viewXml + out.slice(at + original.length);
    return out;
}

function installUpdateHook(vm, onError) {
    const original = vm.emitWorkspaceUpdate;
    vm.emitWorkspaceUpdate = function (...args) {
        const hadOwnEmit = Object.prototype.hasOwnProperty.call(this, 'emit');
        const prevEmit = this.emit;
        this.emit = function (event, data, ...rest) {
            if (event === 'workspaceUpdate' && data && typeof data.xml === 'string') {
                try {
                    data = Object.assign({}, data, { xml: sugarWorkspaceXml(vm, data.xml) });
                } catch (e) {
                    if (onError) onError(e);
                }
            }
            return prevEmit.call(this, event, data, ...rest);
        };
        try {
            return original.apply(this, args);
        } finally {
            if (hadOwnEmit) this.emit = prevEmit;
            else delete this.emit;
        }
    };
    return () => {
        vm.emitWorkspaceUpdate = original;
    };
}

function ensureHiddenVars(vm, res) {
    const stage = vm.runtime.getTargetForStage();
    if (res.usesStack && !stage.variables[C.STACK_ID]) stage.createVariable(C.STACK_ID, C.STACK_NAME, 'list');
    for (const tmp of res.tmpVars) {
        if (!stage.variables[tmp]) stage.createVariable(tmp, tmp, '');
    }
}

function writeXmlToTarget(vm, xmlText) {
    const target = vm.editingTarget;
    if (!target) throw new Error('no editing target');
    const name = target.getName ? target.getName() : (target.sprite && target.sprite.name) || 'target';

    const sb3 = core.xmlToSb3Blocks(xmlText);
    const res = core.desugarBlocks(sb3, name);
    const internal = core.toVmBlocks(res.blocks);

    ensureHiddenVars(vm, res);
    const blocks = target.blocks;
    blocks._blocks = internal.blocks;
    blocks._scripts = internal.scripts;
    blocks.resetCache();
    vm.runtime.emitProjectChanged();
    return { warnings: res.warnings, tmpVars: res.tmpVars, usesStack: res.usesStack };
}

function cleanupOrphans(vm) {
    const stage = vm.runtime.getTargetForStage();
    if (!stage) return [];
    const used = new Set();
    for (const t of vm.runtime.targets) {
        const blocks = t.blocks && t.blocks._blocks;
        if (!blocks) continue;
        for (const b of Object.values(blocks)) {
            if (!b || !b.fields) continue;
            for (const f of Object.values(b.fields)) if (f && f.id) used.add(f.id);
        }
    }
    const removed = [];
    for (const id of Object.keys(stage.variables)) {
        if (id.startsWith(C.PREFIX) && !used.has(id)) {
            if (typeof stage.deleteVariable === 'function') stage.deleteVariable(id);
            else delete stage.variables[id];
            removed.push(id);
        }
    }
    return removed;
}

export default {
    stripHiddenVars, usesAddon, sugarWorkspaceXml, installUpdateHook,
    ensureHiddenVars, writeXmlToTarget, cleanupOrphans
};