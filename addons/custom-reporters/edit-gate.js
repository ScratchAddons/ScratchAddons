'use strict';
import bridge from './lib/bridge-core.js';
import core from './lib/index.js';
import { enforceReporterWarps, refreshProcedurePalette } from './blocks.js';

const C = core.constants;
const RETURN = C.ADDON_RETURN;
const SYNC_MS = 150;

const STRUCTURAL_EVENTS = new Set([
    'create', 'delete', 'change', 'move',
    'block_create', 'block_delete', 'block_change', 'block_move'
]);
const FLUSH_ON = new Set(['endDrag']);

export function installGate(Blockly, vm, workspace, log, onError) {
    const nativeListener = vm.blockListener;
    let active = bridge.usesAddon(vm);
    let timer = null;
    let dirtyTarget = null;

    const sync = (force = false) => {
        clearTimeout(timer);
        timer = null;
        if (!force && !dirtyTarget) return;
        const id = dirtyTarget || (vm.editingTarget && vm.editingTarget.id);
        dirtyTarget = null;
        if (!vm.editingTarget || vm.editingTarget.id !== id) return;
        try {
            enforceReporterWarps(workspace);
            const dom = Blockly.Xml.workspaceToDom(workspace);
            const res = bridge.writeXmlToTarget(vm, new XMLSerializer().serializeToString(dom));
            res.warnings.forEach(w => log.warn(w));
            refreshProcedurePalette(workspace, Blockly);
        } catch (e) {
            log.error('could not convert the workspace to vanilla blocks (VM left unchanged)', e);
            if (onError) onError(e);
        }
    };
    const schedule = () => {
        dirtyTarget = vm.editingTarget && vm.editingTarget.id;
        clearTimeout(timer);
        timer = setTimeout(sync, SYNC_MS);
    };
    const createsAddonBlock = e => {
        const ids = e.ids || (e.blockId ? [e.blockId] : []);
        return ids.some(id => {
            const b = workspace.getBlockById(id);
            return b && b.type === RETURN;
        });
    };

    const runStandaloneReporter = blockId => {
        const target = vm.editingTarget;
        if (!target) return;

        const tmpId = C.TEMP_PREFIX + blockId;

        // sync changed inputs before scratch vm gets ideas
        sync(true);

        const stage = vm.runtime.getTargetForStage();
        const stackVar = stage && stage.variables && stage.variables[C.STACK_ID];
        if (stackVar && Array.isArray(stackVar.value)) stackVar.value.length = 0;

        const tmpVar = stage && stage.lookupVariableById && stage.lookupVariableById(tmpId);
        if (tmpVar) tmpVar.value = '';

        try {
            vm.runtime.toggleScript(blockId, {target, stackClick: true});
        } catch (e) {
            log.warn('could not run reporter block', e);
            return;
        }

        let attempts = 0;
        const poll = () => {
            attempts++;
            if (attempts > 150) {
                log.warn('standalone reporter timed out', { blockId });
                return;
            }
            const stillRunning = vm.runtime.threads.some(t =>
                t && t.target === target && t.topBlock === blockId &&
                typeof t.status !== 'undefined' && t.status !== 4 && !t.isKilled);
            if (stillRunning) {
                setTimeout(poll, 20);
                return;
            }

            const tmp = stage && stage.lookupVariableById && stage.lookupVariableById(tmpId);
            const value = tmp && tmp.value;

            try {
                vm.runtime.visualReport(blockId, value);
            } catch (e) { }
        };
        setTimeout(poll, 20);
    };

    // desugar moves prelude blocks around, so scratch vm may disagree about the top block
    const handleSpecialClick = blockId => {
        if (!blockId) return false;
        const wsBlock = workspace.getBlockById(blockId);
        if (!wsBlock) return false;
        if (typeof wsBlock.getParent === 'function' && wsBlock.getParent()) return false;

        const target = vm.editingTarget;
        if (!target || !target.blocks) return false;
        const vmBlock = target.blocks.getBlock(blockId);
        if (!vmBlock) return false;

        if (wsBlock.type === 'procedures_call' && wsBlock.addonReporter_) {
            runStandaloneReporter(blockId);
            return true;
        }

        if (!vmBlock.topLevel) {
            let topId = blockId;
            let cur = vmBlock;
            let safety = 0;
            while (cur && cur.parent && safety++ < 1000) {
                topId = cur.parent;
                cur = target.blocks.getBlock(topId);
            }
            const isHat = !!(cur && cur.opcode && /^(event_when|control_start_as_clone|procedures_definition)/.test(cur.opcode));
            if (cur && cur.topLevel && !isHat) {
                 try {
                     vm.runtime._pushThread(topId, target);
                     return true;
                 } catch (e) {
                     log.warn('could not run stack', e);
                 }
             }
        }
        return false;
    };

    const gateListener = e => {
        if (e.type === 'create' || e.type === 'block_create') {
            if (!active && createsAddonBlock(e)) active = true;
        }
        const isClick = (e.type === 'click' && e.targetType === 'block') ||
                        e.element === 'stackclick' || e.type === 'stackclick';
        if (isClick) {
        }
        if (!active) return nativeListener(e);

        if (isClick && e.blockId) {
            if (handleSpecialClick(e.blockId)) {
                return;
            }
            return nativeListener(e);
        }

        if (STRUCTURAL_EVENTS.has(e.type)) {
            schedule();
            return undefined;
        }
        if (FLUSH_ON.has(e.type) || FLUSH_ON.has(e.element)) sync();

        return nativeListener(e);
    };

    workspace.removeChangeListener(nativeListener);
    workspace.addChangeListener(gateListener);
    return {
        flush: sync,
        setActive(v) { active = v; },
        uninstall() {
            sync();
            workspace.removeChangeListener(gateListener);
            workspace.addChangeListener(nativeListener);
        }
    };
}