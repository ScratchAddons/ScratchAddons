'use strict';
import C from './constants.js';
import U from './blockutil.js';
import _desugar2 from './desugar.js';
const { desugarTarget } = _desugar2;
import _resugar3 from './resugar.js';
const { resugarTarget, dropUnusedHiddenVars: cleanHiddenVars } = _resugar3;
import sb3xml from './sb3-xml.js';

const clone = x => JSON.parse(JSON.stringify(x));

function desugarProject(project) {
    const p = clone(project);
    const ctx = { warnings: [], tmpVars: new Set(), usesStack: false };
    for (const t of p.targets) desugarTarget(t, ctx);
    const stage = p.targets.find(t => t.isStage);
    if (stage) {
        stage.variables = stage.variables || {};
        stage.lists = stage.lists || {};
        if (ctx.usesStack && !stage.lists[C.STACK_ID]) stage.lists[C.STACK_ID] = [C.STACK_NAME, []];
        for (const tmp of ctx.tmpVars) if (!stage.variables[tmp]) stage.variables[tmp] = [tmp, 0];
    }
    return { project: p, warnings: ctx.warnings };
}

function resugarProject(project) {
    const p = clone(project);
    const ctx = { warnings: [] };
    for (const t of p.targets) resugarTarget(t, ctx);
    cleanHiddenVars(p);
    return { project: p, warnings: ctx.warnings };
}

function desugarBlocks(sb3Blocks, name) {
    const target = { name: name || 'target', blocks: clone(sb3Blocks) };
    const ctx = { warnings: [], tmpVars: new Set(), usesStack: false };
    desugarTarget(target, ctx);
    return { blocks: target.blocks, tmpVars: Array.from(ctx.tmpVars), usesStack: ctx.usesStack, warnings: ctx.warnings };
}

function markReporterCalls(blocks, extraIds = new Set()) {
    const idsToMark = new Set(extraIds);
    for (const b of Object.values(blocks)) {
        if (!U.isBlock(b)) continue;
        for (const [n, inp] of Object.entries(b.inputs || {})) {
            if (!U.isSubstack(n)) U.inputIds(inp).forEach(r => idsToMark.add(r));
        }
    }
    for (const id of idsToMark) {
        const c = blocks[id];
        if (U.isBlock(c) && c.opcode === 'procedures_call' && c.mutation) c.mutation.addonreporter = 'true';
    }
    return blocks;
}

function resugarBlocks(sb3Blocks) {
    const target = { name: 'view', blocks: clone(sb3Blocks) };
    const ctx = { warnings: [], standaloneReporters: new Set() };
    resugarTarget(target, ctx);
    return markReporterCalls(target.blocks, ctx.standaloneReporters);
}

export default {
    desugarProject, resugarProject, desugarBlocks, resugarBlocks, markReporterCalls,
    cleanHiddenVars, constants: C, ...sb3xml
};
