import { defineReturn, wrapCalls, setMainWorkspace } from './blocks.js';
import { installPalette } from './palette.js';
import { installGate } from './edit-gate.js';
import { installHooks } from './vm-hooks.js';

export default async function ({ addon, console }) {
    const vm = addon.tab.traps.vm;
    const Blockly = await addon.tab.traps.getBlockly();

    defineReturn(Blockly, console);
    wrapCalls(Blockly, console);

    const gate = { current: null };
    const uninstallVm = installHooks(vm, gate, console);

    let attached = null;
    let uninstallPalette = () => { };
    const attach = workspace => {
        if (gate.current) gate.current.uninstall();
        uninstallPalette();
        attached = workspace;
        setMainWorkspace(workspace);
        gate.current = installGate(Blockly, vm, workspace, console);
        uninstallPalette = installPalette(Blockly, workspace, console);
        vm.refreshWorkspace();
    };

    const poll = setInterval(() => {
        const ws = addon.tab.traps.getWorkspace();
        if (ws && ws !== attached) attach(ws);
    }, 500);
    const first = addon.tab.traps.getWorkspace();
    if (first) attach(first);

    addon.self.addEventListener('disabled', () => {
        clearInterval(poll);
        if (gate.current) gate.current.uninstall();
        uninstallPalette();
        uninstallVm();
        vm.refreshWorkspace();
    });
}
