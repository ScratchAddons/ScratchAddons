import core from './lib/index.js';

const C = core.constants;
const RETURN = C.ADDON_RETURN;

export function defineReturn(Blockly, log) {
    if (Blockly.Blocks[RETURN]) return;
    Blockly.Blocks[RETURN] = {
        init() {
            const json = {
                message0: 'return %1',
                args0: [{ type: 'input_value', name: 'VALUE' }],
                extensions: ['colours_more', 'shape_end']
            };
            try {
                this.jsonInit(json);
            } catch (e) {
                log.warn('return block: scratch-blocks extensions unavailable, using fallback look', e);
                this.jsonInit({
                    message0: 'return %1',
                    args0: [{ type: 'input_value', name: 'VALUE' }],
                    previousStatement: null,
                    colour: '#FF6680',
                    colourSecondary: '#FF4D6A',
                    colourTertiary: '#E64D66'
                });
            }
        }
    };
}

function makeReporter(Blockly, block) {
    if (block.addonReporter_) return;
    block.addonReporter_ = true;
    block.setPreviousStatement(false);
    block.setNextStatement(false);
    block.setOutput(true, ['Number', 'String']);
    if (typeof block.setOutputShape === 'function' && Blockly.OUTPUT_SHAPE_ROUND !== undefined) {
        block.setOutputShape(Blockly.OUTPUT_SHAPE_ROUND);
    }
    if (block.rendered && typeof block.initSvg === 'function') {
        try { block.render(); } catch (e) { }
    }
}

let mainWs = null;
export function setMainWorkspace(ws) {
    mainWs = ws;
}

export function wrapCalls(Blockly, log) {
    const def = Blockly.Blocks.procedures_call;
    if (!def || def.addonWrapped_) return;
    const origInit = def.init;
    def.init = function (...args) {
        origInit.apply(this, args);
        const origDom = this.domToMutation;
        const origMut = this.mutationToDom;
        this.domToMutation = function (xml) {
            origDom.call(this, xml);
            if (!xml || !xml.getAttribute) return;
            if (xml.getAttribute('addonreporter') === 'true') {
                makeReporter(Blockly, this);
            } else if (this.workspace && this.workspace.isFlyout && mainWs) {
                const code = xml.getAttribute('proccode');
                if (code && collectReporters(mainWs).has(code)) {
                    makeReporter(Blockly, this);
                }
            }
        };
        this.mutationToDom = function (...a) {
            const el = origMut.apply(this, a);
            if (el && this.addonReporter_) el.setAttribute('addonreporter', 'true');
            return el;
        };
    };
    def.addonWrapped_ = true;
}

export function collectReporters(workspace) {
    const set = new Set();
    for (const b of workspace.getAllBlocks(false)) {
        if (b.type === 'procedures_call' && b.addonReporter_) {
            set.add(b.getProcCode ? b.getProcCode() : b.mutationToDom().getAttribute('proccode'));
        } else if (b.type === RETURN) {
            const root = b.getRootBlock();
            if (root && root.type === 'procedures_definition') {
                const input = root.getInput('custom_block');
                const proto = input && input.connection && input.connection.targetBlock();
                if (proto) set.add(proto.mutationToDom().getAttribute('proccode'));
            }
        }
    }
    return set;
}

function setMutationWarp(block, code) {
    if (!block || !code) return false;
    try {
        block.warp = true;
        if (typeof block.mutationToDom !== 'function') return false;
        const mutation = block.mutationToDom();
        if (!mutation) return false;
        if (mutation.getAttribute('warp') === 'true') return false;
        if (typeof mutation.setAttribute !== 'function') return false;
        mutation.setAttribute('warp', 'true');
        if (typeof block.domToMutation === 'function') block.domToMutation(mutation);
        return true;
    } catch (e) {
        return false;
    }
}

let lastReporterSignature = null;

export function refreshProcedurePalette(workspace, Blockly) {
    if (!workspace) return;
    try {
        const reporters = collectReporters(workspace);
        const signature = Array.from(reporters).sort().join('\n');
        if (signature === lastReporterSignature) return;

        const widgetOpen = Blockly && Blockly.WidgetDiv &&
            typeof Blockly.WidgetDiv.isVisible === 'function' && Blockly.WidgetDiv.isVisible();
        const contextMenuOpen = typeof document !== 'undefined' &&
            !!document.querySelector('.blocklyContextMenu');
        if (widgetOpen || contextMenuOpen) {
            setTimeout(() => refreshProcedurePalette(workspace, Blockly), 200);
            return;
        }

        lastReporterSignature = signature;
        const toolbox = typeof workspace.getToolbox === 'function' ? workspace.getToolbox() : null;
        const flyout = typeof workspace.getFlyout === 'function' ? workspace.getFlyout() : null;
        if (toolbox && flyout && typeof toolbox.getInitialFlyoutContents === 'function' && typeof flyout.show === 'function') {
            if (typeof flyout.setRecyclingEnabled === 'function') flyout.setRecyclingEnabled(false);
            flyout.show(toolbox.getInitialFlyoutContents());
            if (typeof flyout.setRecyclingEnabled === 'function') flyout.setRecyclingEnabled(true);
        }
        if (toolbox && typeof toolbox.refreshSelection === 'function') toolbox.refreshSelection();
    } catch (e) {
        // ¯\_(ツ)_/¯
    }
}

export function enforceReporterWarps(workspace) {
    if (!workspace) return;
    const reporters = collectReporters(workspace);
    for (const block of workspace.getAllBlocks(false)) {
        if (block.type === 'procedures_prototype') {
            const mutation = typeof block.mutationToDom === 'function' ? block.mutationToDom() : null;
            const code = mutation && mutation.getAttribute('proccode');
            if (code && reporters.has(code)) setMutationWarp(block, code);
        } else if (block.type === 'procedures_call') {
            const mutation = typeof block.mutationToDom === 'function' ? block.mutationToDom() : null;
            const code = block.getProcCode ? block.getProcCode() : mutation && mutation.getAttribute('proccode');
            if (code && reporters.has(code)) {
                setMutationWarp(block, code);
                if (block.outputConnection) block.addonReporter_ = true;
            }
        }
    }
}