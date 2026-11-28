import TextToPath from "./text-to-path.js";
import { cleanResult, closeCoincidentEndpoints } from "./paper-helpers.js";

// Copies stay detached until every selected operand has produced a result.
// Geometry travels through project coordinates only when crossing a parent boundary.
export function pathInSpace(item, paper, matrix = item.globalMatrix) {
  let path = item.clone(false);
  path.matrix.reset();
  if (item instanceof paper.Shape) path = path.toPath(false);
  if (item instanceof paper.PointText) {
    path = TextToPath.convert(path, paper);
    if (path) path.copyAttributes(item, true);
  }
  if (!(path instanceof paper.Path || path instanceof paper.CompoundPath)) throw Error("unsupported-paint");
  path.selected = false;
  closeCoincidentEndpoints(path, paper);
  if (matrix) path.transform(matrix);
  return path;
}

function inverse(matrix) {
  const result = matrix.inverted();
  if (!result) throw Error("unsupported-paint");
  return result;
}

export function moveFromProject(item, parent) {
  item.transform(inverse(parent.globalMatrix));
  return item;
}

export function unionRegions(paths, check) {
  if (!paths.length) throw Error("unsupported-paint");
  return paths.reduce((region, path) => {
    check();
    return region.unite(path, { insert: false });
  });
}

// A synchronous Paper call cannot be interrupted mid-intersection. Limit
// operands before starting and check elapsed time between pairs.
export function operationBudget(roots) {
  let items = 0,
    segments = 0,
    pairs = 0;
  function count(item) {
    if (++items > 512) throw Error("budget-exceeded");
    segments += item.segments?.length ?? 0;
    if (segments > 2048) throw Error("budget-exceeded");
    for (const child of item.children ?? []) count(child);
  }
  for (const root of roots) count(root);
  const end = performance.now() + 500;
  return () => {
    if (++pairs > 2048 || performance.now() > end) throw Error("budget-exceeded");
  };
}

// An unfilled editable target keeps its stroke style. Split its centreline at
// the cut boundary; the fork's trace:false implementation takes one Path at a time.
function clipStroke(path, clip, op, paper) {
  const parts = path instanceof paper.CompoundPath ? path.children : [path];
  const pieces = [];
  for (const part of parts) {
    const result = part.clone(false)[op](clip, { trace: false, insert: false });
    const paths = result.children ? result.removeChildren() : [result];
    pieces.push(...paths.filter((p) => p.length > 0));
  }
  if (!pieces.length) return null;
  return pieces.length === 1 ? pieces[0] : new paper.CompoundPath({ children: pieces, insert: false });
}

export function clipItem(item, regions, op, paper, check) {
  if (item.clipMask || item.clipped) throw Error("unsupported-paint");
  if (item instanceof paper.Group) {
    const group = item.clone({ insert: false, deep: false });
    for (const child of item.children) {
      const result = clipItem(child, regions, op, paper, check);
      if (result) group.addChild(result);
    }
    return group.children.length ? group : null;
  }
  const worldToLocal = inverse(item.globalMatrix);
  let result = pathInSpace(item, paper, null);
  const strokeOnly = !result.hasFill() && result.hasStroke();
  let changed = false;
  for (const region of regions) {
    check();
    const clip = region.clone(false);
    clip.transform(worldToLocal);
    if (!result.bounds.intersects(clip.bounds)) {
      if (op === "intersect") return null;
      continue;
    }
    result = strokeOnly ? clipStroke(result, clip, op, paper) : cleanResult(result[op](clip, { insert: false }));
    if (!result) return null;
    changed = true;
  }
  if (!changed) return item.clone(false);
  result.copyAttributes(item, true);
  result.transform(item.matrix);
  return result;
}

// Paper's area Booleans return simple, disjoint or nested contours. Each
// outer boundary is one movable piece; its immediately contained holes travel with it.
function connectedPieces(region, paper) {
  if (!(region instanceof paper.CompoundPath)) return [region];
  const paths = region.removeChildren().sort((a, b) => Math.abs(b.area) - Math.abs(a.area));
  const entries = [];
  for (const path of paths) {
    const point = path.getInteriorPoint();
    const parent = entries.findLast(({ path: outer }) => outer.bounds.contains(path.bounds) && outer.contains(point));
    const hole = !!parent && !parent.hole;
    const holes = [];
    if (hole) parent.holes.push(path);
    entries.push({ path, hole, holes });
  }
  return entries
    .filter((e) => !e.hole)
    .map(({ path, holes }) =>
      holes.length ? new paper.CompoundPath({ children: [path, ...holes], insert: false }) : path
    );
}

// Process back to front so each overlap inherits the style and stacking position of its visible owner.
export function divideItems(items, paper) {
  let regions = [];
  const check = operationBudget(items);
  for (const owner of items) {
    let shape = pathInSpace(owner, paper);
    // Disjoint inputs can still have self-crossings or redundant nonzero rings.
    const nonzero = shape.fillRule !== "evenodd";
    shape = shape.resolveCrossings().reorient(nonzero, true);
    let exclusive = shape;
    const next = [];
    for (const region of regions) {
      check();
      if (!region.path.bounds.intersects(shape.bounds)) {
        next.push(region);
        continue;
      }
      const overlap = cleanResult(region.path.intersect(shape, { insert: false }));
      const remainder = cleanResult(region.path.subtract(shape, { insert: false }));
      if (exclusive) exclusive = cleanResult(exclusive.subtract(region.path, { insert: false }));
      if (overlap) next.push({ path: overlap, owner });
      if (remainder) next.push({ path: remainder, owner: region.owner });
    }
    if (exclusive) next.push({ path: exclusive, owner });
    regions = next;
  }
  const outputs = new Map(items.map((item) => [item, []]));
  for (const { path, owner } of regions) {
    for (const piece of connectedPieces(path, paper)) {
      piece.copyAttributes(owner, true);
      outputs.get(owner).push(moveFromProject(piece, owner.parent));
    }
  }
  return outputs;
}

// Stage all insertions at their original stacking slots. An insertion failure
// can then be rolled back while the original artwork is still in the costume.
export function replaceItems(outputs, retained = [], selectResults = true) {
  const inserted = [];
  try {
    for (const [source, pieces] of outputs) {
      for (const piece of pieces) {
        piece.selected = false;
        if (!piece.insertBelow(source)) throw Error("paint-incomplete");
        inserted.push(piece);
      }
    }
  } catch (error) {
    for (const piece of inserted) piece.remove();
    throw error;
  }
  for (const source of outputs.keys()) {
    source.selected = false;
    source.remove();
  }
  if (selectResults) for (const piece of inserted) piece.selected = true;
  for (const source of retained) source.selected = true;
}
