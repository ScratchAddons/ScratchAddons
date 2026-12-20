import TextToPath from "./text-to-path.js";
import { assertUnclipped, cleanResult, closeCoincidentEndpoints } from "./paper-helpers.js";
import { PaintOperationError } from "./paint-errors.js";

// Copy a shape or trace text in its own local coordinates. Keep the copy
// detached until the operation succeeds.
function localPath(item, paper) {
  let path = item.clone(false);
  path.matrix.reset();
  if (item instanceof paper.Shape) path = path.toPath(false);
  if (item instanceof paper.PointText) {
    path = TextToPath.convert(path, paper);
    if (!path) return null;
    path.copyAttributes(item, true);
  }
  if (!(path instanceof paper.Path || path instanceof paper.CompoundPath))
    throw new PaintOperationError("unsupported-paint", `Cannot convert ${item.className} to a path`);
  path.selected = false;
  closeCoincidentEndpoints(path, paper);
  return path;
}

// Convert a shape to a path in canvas coordinates so shapes in different
// groups line up. Flattening a clipped item would lose its mask.
export function pathInSpace(item, paper) {
  assertUnclipped(item, paper);
  const path = localPath(item, paper);
  if (path) path.transform(item.globalMatrix);
  return path;
}

function inverse(matrix) {
  const result = matrix.inverted();
  // An imported transform can collapse a shape to a line or point. There is
  // then no way to map a result back to the original item's coordinates.
  if (!result) throw new PaintOperationError("unsupported-paint", "Artwork has a non-invertible transform");
  return result;
}

// Convert a result in canvas coordinates back to its destination parent's coordinates.
export function moveFromProject(item, parent) {
  item.transform(inverse(parent.globalMatrix));
  return item;
}

// Join paths into one region. Used by Unite and to make a group a single cutter.
export function unionRegions(paths, check) {
  if (!paths.length) return null;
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
    if (++items > 512) throw new PaintOperationError("budget-exceeded", "Too many selected items");
    segments += item.segments?.length ?? 0;
    if (segments > 2048) throw new PaintOperationError("budget-exceeded", "Too many path segments");
    for (const child of item.children ?? []) count(child);
  }
  for (const root of roots) count(root);
  const end = performance.now() + 500;
  return () => {
    if (++pairs > 2048 || performance.now() > end) throw new PaintOperationError("budget-exceeded");
  };
}

// Keep the portions of an unfilled path's stroke inside or outside the cutter.
// Paper's trace:false Boolean mode cuts along the path instead of treating it
// as a filled shape, and accepts one Path at a time.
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

// Subtract or intersect each shape within a selected root, preserving its
// group hierarchy. Cut regions arrive in canvas coordinates and are converted
// to each leaf's local coordinates. null means the shape was fully removed;
// undefined means a target could not be traced and the operation should stop.
export function clipItem(item, regions, op, paper, check) {
  // A selected child can be cut inside its original clipping group, where
  // the group still masks the result. The mask and clipped group themselves
  // cannot be cut without changing the clipping geometry.
  if (item.clipMask || item.clipped) throw new PaintOperationError("unsupported-paint", "Artwork uses a clipping mask");
  if (item instanceof paper.Group) {
    const group = item.clone({ insert: false, deep: false });
    for (const child of item.children) {
      const result = clipItem(child, regions, op, paper, check);
      if (result === undefined) return undefined;
      if (result) group.addChild(result);
    }
    return group.children.length ? group : null;
  }
  const worldToLocal = inverse(item.globalMatrix);
  let result = localPath(item, paper);
  if (!result) return undefined;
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
  // Paper Boolean operations can lose the target's original appearance.
  result.copyAttributes(item, true);
  result.transform(item.matrix);
  return result;
}

// Split a Boolean result into separately selectable shapes. A compound path
// can contain multiple separate shapes, each with its own holes.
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

// Split all shapes into distinct, non-overlapping regions. Process back to
// front so each overlap inherits the style and stacking position of the
// frontmost shape covering it.
export function divideItems(items, paper) {
  let regions = [];
  const check = operationBudget(items);
  for (const owner of items) {
    let shape = pathInSpace(owner, paper);
    if (!shape) return null;
    // Disjoint inputs can still have self-crossings or redundant nonzero rings.
    const nonzero = shape.fillRule !== "evenodd";
    shape = shape.resolveCrossings().reorient(nonzero, true);
    // Track the part of the new shape that lies outside the existing regions.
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
      // The earlier regions are already disjoint. Remove their coverage from
      // the new shape so its remaining pieces can be added without overlaps.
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

// Stage all insertions at their original stacking slots. Roll them back
// if Paper's insertBelow returns false or throws, while the originals are intact.
export function replaceItems(outputs, retained = [], selectResults = true) {
  const inserted = [];
  try {
    for (const [source, pieces] of outputs) {
      for (const piece of pieces) {
        piece.selected = false;
        if (!piece.insertBelow(source)) throw new Error("Could not insert the Boolean result");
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
