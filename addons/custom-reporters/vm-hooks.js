import bridge from './lib/bridge-core.js';
import core from './lib/index.js';

const C = core.constants;

export function installHooks(vm, gateRef, log, onError) {
    const undo = [];

    undo.push(bridge.installUpdateHook(vm, e => {
        log.error('view transform failed, showing the vanilla blocks instead', e);
        if (onError) onError(e);
    }));

    const prevEmit = vm.emitWorkspaceUpdate;
    vm.emitWorkspaceUpdate = function (...a) {
        if (gateRef.current) gateRef.current.setActive(bridge.usesAddon(vm));
        return prevEmit.apply(this, a);
    };
    undo.push(() => { vm.emitWorkspaceUpdate = prevEmit; });

    const prevSetEditing = vm.setEditingTarget;
    vm.setEditingTarget = function (...a) {
        if (gateRef.current) gateRef.current.flush();
        return prevSetEditing.apply(this, a);
    };
    undo.push(() => { vm.setEditingTarget = prevSetEditing; });

    const prevToJson = vm.toJSON;
    vm.toJSON = function (targetId, ...rest) {
        if (!targetId) {
            if (gateRef.current) gateRef.current.flush();
            try { bridge.cleanupOrphans(vm); } catch (e) { log.warn('cleanup failed', e); }
        }
        return prevToJson.call(this, targetId, ...rest);
    };
    undo.push(() => { vm.toJSON = prevToJson; });

    const runtime = vm.runtime;
    const origStopAll = runtime.stopAll;
    runtime.stopAll = function (...a) {
        const r = origStopAll.apply(this, a);
        try {
            const stage = this.getTargetForStage();
            const list = stage && stage.variables[C.STACK_ID];
            if (list && Array.isArray(list.value)) list.value.length = 0;
        } catch (e) { log.warn('could not clear the return stack', e); }
        return r;
    };
    undo.push(() => { runtime.stopAll = origStopAll; });

    return () => undo.reverse().forEach(f => f());
}