import core from './lib/index.js';
import { collectReporters } from './blocks.js';

const C = core.constants;
const RETURN = C.ADDON_RETURN;
const RETURN_XML =
    `<block type="${RETURN}"><value name="VALUE"><shadow type="text"><field name="TEXT"></field></shadow></value></block>`;

export function installPalette(Blockly, workspace, log) {
    if (typeof workspace.registerToolboxCategoryCallback !== 'function') {
        log.warn('palette: registerToolboxCategoryCallback missing, return block not added to the palette');
        return () => { };
    }
    const original = typeof workspace.getToolboxCategoryCallback === 'function' ?
        workspace.getToolboxCategoryCallback('PROCEDURE') : null;
    if (!original) {
        log.warn('palette: original PROCEDURE callback not found');
        return () => { };
    }
    const wrapped = ws => {
        const list = original(ws);
        try {
            const reporters = collectReporters(workspace);
            for (const el of list) {
                if (!el || el.tagName !== 'block' || !el.querySelector || el.getAttribute('type') !== 'procedures_call') continue;
                const m = el.querySelector('mutation');
                if (m && reporters.has(m.getAttribute('proccode'))) m.setAttribute('addonreporter', 'true');
            }
            list.push(Blockly.utils.xml.textToDom(RETURN_XML));
        } catch (e) {
            log.warn('palette: could not append return block, giving up on it', e);
        }
        return list;
    };
    workspace.registerToolboxCategoryCallback('PROCEDURE', wrapped);
    return () => workspace.registerToolboxCategoryCallback('PROCEDURE', original);
}