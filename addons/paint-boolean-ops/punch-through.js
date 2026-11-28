import { clipPath, operationBudget, pathInSpace, replaceItems, unionRegions } from "./boolean-operations.js";
import { getLeafPaths } from "./paper-helpers.js";
import { paintedUnion, traceTextContours } from "./painted-union.js";
import { operationResultToPaperItem, VectorOffsetService } from "./vector-offset-service.js";

const painted = item => item.hasFill() || item.hasStroke();
const boundsOf = item => item.getBounds(item.globalMatrix, { stroke: true });
const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve));

// A separately selected raster or other unsupported item still counts as a
// second selection. Never widen an explicit selection to the whole stack.
function isSoleSelection(paper, cutter) {
  const selected = paper.project?.selectedItems ?? [];
  return selected.includes(cutter) && selected.every(item => !item.layer?.data?.isPaintingLayer ||
    item.guide || item === cutter || item.isDescendant(cutter));
}

function localClip(region, item) {
  if (item.globalMatrix.isIdentity()) return region;
  const inverse = item.globalMatrix.inverted();
  if (!inverse) throw Error("unsupported-paint");
  const clip = region.clone(false);
  clip.transform(inverse);
  return clip;
}

// Search siblings below the cutter, descending into eligible groups. A compound
// stays one operand so its holes, islands and fill rule travel together.
export async function findPunchTargets(paper, cutter, getService, current) {
  if (!cutter.isEditable() || !cutter.opacity || cutter.clipMask || cutter.guide) return [];
  for (let p = cutter.parent; p && !(p instanceof paper.Layer); p = p.parent) {
    if (!p.opacity || p.clipped || p.blendMode !== "normal") return [];
  }
  const bounds = boundsOf(cutter);
  const candidates = [];
  const scan = operationBudget([]);
  function visit(item, root) {
    scan();
    if (item.locked || !item.visible || !item.opacity || item.guide || item.clipMask ||
        item.data.saPboExpandPreview || !bounds.intersects(boundsOf(item))) return;
    if (item.clipped || item.blendMode !== "normal") throw Error("unsupported-paint");
    if (item instanceof paper.Group) {
      for (const child of item.children) visit(child, root);
    } else {
      if (!(item instanceof paper.Path || item instanceof paper.CompoundPath ||
          item instanceof paper.Shape || item instanceof paper.PointText)) throw Error("unsupported-paint");
      if (painted(item)) candidates.push({ item, root });
    }
  }
  for (const sibling of cutter.parent.children) {
    if (sibling === cutter) break;
    visit(sibling, sibling);
  }
  if (!candidates.length) return [];
  const operands = [cutter, ...candidates.map(c => c.item)];
  const check = operationBudget(operands);
  // The cutter will be removed in full. Reject a protected or hidden part
  // instead of consuming it as a side effect of cutting the visible parts.
  function validate(item) {
    check();
    if (item.locked || !item.visible || !item.opacity || item.guide || item.clipMask ||
        item.clipped || item.blendMode !== "normal") throw Error("unsupported-paint");
    if (item instanceof paper.Group) {
      for (const child of item.children) validate(child);
    } else if (!painted(item)) throw Error("unsupported-paint");
  }
  validate(cutter);
  const leaves = getLeafPaths(cutter, paper);
  let region;
  if (leaves.some(item => item.hasStroke() || item instanceof paper.PointText)) {
    const service = await getService();
    if (!current()) return [];
    const union = await paintedUnion(paper, [cutter], service, false);
    region = operationResultToPaperItem(paper, { status: "complete", paths: union.path.contours }, null);
  } else {
    region = unionRegions(leaves.map(item => pathInSpace(item, paper)), check);
  }
  if (!current() || !region) return [];
  const budget = operationBudget([...operands, region]);
  const hits = [];
  let frameStart = performance.now();
  for (const { item, root } of candidates) {
    if (performance.now() - frameStart > 8) {
      await nextFrame();
      frameStart = performance.now();
    }
    if (!current()) return [];
    budget();
    const clip = localClip(region, item);
    let path;
    if (item instanceof paper.PointText) {
      const service = await getService();
      if (!current()) return [];
      const end = performance.now() + 500;
      const contours = await traceTextContours(item, { hasFill: true, hasStroke: false }, service, () => end - performance.now());
      if (!current()) return [];
      path = operationResultToPaperItem(paper, { status: "complete", paths: contours }, item);
    } else path = pathInSpace(item, paper, null);
    const strokeOnly = !item.hasFill() && item.hasStroke();
    if (clipPath(path, clip, "intersect", paper, strokeOnly)) hits.push({ item, root, path, region, strokeOnly });
  }
  return hits;
}

export function applyPunch(paper, cutter, hits, keep) {
  if (!hits.length) return false;
  const outputs = new Map();
  const check = operationBudget([hits[0].region, ...hits.map(hit => hit.path)]);
  for (const { item, path, region, strokeOnly } of hits) {
    check();
    const result = clipPath(path, localClip(region, item), "subtract", paper, strokeOnly);
    if (result) {
      result.copyAttributes(item, true);
      result.transform(item.matrix);
    }
    outputs.set(item, result ? [result] : []);
  }
  // Remove fully emptied nested groups. Untouched siblings retain their
  // original objects, stacking positions and editability.
  for (const { item } of hits) {
    for (let p = item.parent; p && p !== cutter.parent; p = p.parent) {
      if (!p.children.every(child => outputs.get(child)?.length === 0)) break;
      outputs.set(p, []);
    }
  }
  if (!keep) outputs.set(cutter, []);
  replaceItems(outputs, keep ? [cutter] : [], !keep);
  return true;
}

export function createPunchThrough(addon, changed) {
  let state, worker, guide, activeButton;
  let backOnly = false;
  const clearGuide = () => { guide?.remove(); guide = null; };
  const targets = (hits, shift) => shift ? hits.filter(hit => hit.root === hits[0]?.root) : hits;
  function draw() {
    clearGuide();
    if (!activeButton?.isConnected || !state?.hits?.length) return;
    const { paper } = state;
    const layer = paper.project.layers.find(item => item.data.isGuideLayer);
    if (!layer) return;
    guide = new paper.Group({ insert: false, guide: true, locked: true });
    guide.data.saPunchTargets = true;
    for (const { item, path } of targets(state.hits, backOnly)) {
      const mark = path.clone(false);
      mark.transform(item.globalMatrix);
      mark.opacity = 1;
      mark.fillColor = null;
      mark.strokeColor = "#254969";
      mark.strokeWidth = 1.5;
      mark.strokeScaling = false;
      mark.dashArray = [4, 4];
      const halo = mark.clone(false);
      halo.strokeColor = "white";
      halo.strokeWidth = 3;
      guide.addChildren([halo, mark]);
    }
    layer.addChild(guide);
  }
  function refresh(paper, cutter) {
    const redux = addon.tab.redux.state;
    if (!cutter || addon.self.disabled || redux.scratchGui.editorTab.activeTabIndex !== 1 || !isSoleSelection(paper, cutter)) {
      reset(); return false;
    }
    const undo = redux.scratchPaint.undo;
    if (state?.cutter === cutter && state.undo === undo) return !!state.hits?.length;
    reset();
    const entry = state = { paper, cutter, undo };
    const valid = entry.current = () => state === entry && !addon.self.disabled && cutter.isInserted() && paper.project === cutter.project &&
      addon.tab.redux.state.scratchGui.editorTab.activeTabIndex === 1 && addon.tab.redux.state.scratchPaint.undo === undo;
    entry.ready = (async () => {
      await nextFrame();
      if (!valid()) return [];
      const hits = await findPunchTargets(paper, cutter, () => worker ??= VectorOffsetService.create(paper).catch(error => {
        worker = null; throw error;
      }), valid);
      return valid() ? hits : [];
    })().catch(error => { entry.error = error; return []; }).then(hits => {
      if (valid()) { entry.hits = hits; draw(); changed(); }
      return hits;
    });
    return false;
  }
  function reset() { state = null; clearGuide(); }
  async function commit(paper, cutter, shift, keep) {
    // Re-read the scene on activation: a drag or a reorder can have happened
    // since the preview. A selection, history or costume change cancels it.
    reset();
    refresh(paper, cutter);
    const entry = state;
    if (!entry) return false;
    const hits = await entry.ready;
    if (!entry.current()) return false;
    if (!isSoleSelection(paper, cutter)) return false;
    reset();
    if (entry.error) throw entry.error;
    return applyPunch(paper, cutter, targets(hits, shift), keep);
  }
  function highlight(button, shift) {
    if (activeButton === button && backOnly === shift) return;
    activeButton = button; backOnly = shift; draw();
  }
  addon.self.addEventListener("disabled", () => {
    reset(); activeButton = null;
    worker?.then(service => service.dispose(), () => {});
    worker = null;
  });
  return { refresh, commit, reset, highlight };
}
