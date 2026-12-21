import { PaintOperationError } from "./paint-errors.js";

// A degenerate result has no usable enclosed area, such as a point or a
// zero-area sliver left by a Boolean operation.
const isDegenerate = (r) => {
  if (!r) return true;
  if (r.children) {
    // A compound path is degenerate when every contour is degenerate.
    return r.children.every(isDegenerate);
  }
  // A path with only two anchor points and curved sides can enclose area.
  // The factor of 16 is a heuristic allowance for rounding relative to the bounds' area.
  const bounds = r.bounds;
  return !r.segments?.length || Math.abs(r.area) <= Number.EPSILON * bounds.width * bounds.height * 16;
};

// Removes any empty sub-paths from a boolean op result, then returns the
// cleaned result or null if nothing usable remains.
export const cleanResult = (r) => {
  if (!r) return null;
  if (r.children) {
    for (const child of r.children.slice()) {
      if (isDegenerate(child)) child.remove();
    }
    // Unwrap a single-child CompoundPath to a plain Path.
    if (r.children.length === 1) r = r.reduce();
  }
  if (isDegenerate(r)) {
    r.remove();
    return null;
  }
  return r;
};

// Scratch sometimes stores a closed contour as an open path with coincident endpoints.
const endpointsMeet = (path) =>
  path.segments.length >= 2 && path.firstSegment.point.getDistance(path.lastSegment.point) < 0.01;

export function closeCoincidentEndpoints(item, paper) {
  // Boolean operations distinguish open and closed paths. Close contours
  // whose endpoints already meet, keeping the incoming curve handle.
  for (const path of item instanceof paper.CompoundPath ? item.children : [item]) {
    if (path.closed || !endpointsMeet(path)) continue;
    path.firstSegment.handleIn = path.lastSegment.handleIn;
    path.lastSegment.remove();
    path.closed = true;
  }
}

// Paper's comparison includes the parent groups. Item indices alone only
// order siblings, and the backmost shape supplies the style for Unite.
const backToFront = (a, b) => (a.isBelow(b) ? -1 : a.isAbove(b) ? 1 : 0);

// Return shapes and text on the painting layer, back to front. Closed paths
// include Scratch's open paths whose endpoints already coincide.
export function getPaintingSelected(paper) {
  return paper.project.selectedItems
    .filter(
      (item) =>
        item.layer?.data?.isPaintingLayer &&
        // Selecting a CompoundPath also selects its children in Paper.
        // Treating those contours as separate shapes would fill its holes.
        !(item.parent instanceof paper.CompoundPath) &&
        (item instanceof paper.Shape ||
          item instanceof paper.PointText ||
          item instanceof paper.CompoundPath ||
          (item instanceof paper.Path && (item.closed || endpointsMeet(item))))
    )
    .sort(backToFront);
}

// Return selected roots back to front. A selected group already includes its
// descendants, while individually selected shapes in an unselected group
// can still be operated on separately. Compound paths stay whole.
export function getTopLevelSelected(paper) {
  const selected = new Set(paper.project.selectedItems);
  return [...selected]
    .filter((item) => {
      if (!item.layer?.data?.isPaintingLayer || item.parent instanceof paper.CompoundPath) return false;
      for (let p = item.parent; p; p = p.parent) if (selected.has(p)) return false;
      return (
        item instanceof paper.Path ||
        item instanceof paper.CompoundPath ||
        item instanceof paper.Group ||
        item instanceof paper.Shape ||
        item instanceof paper.PointText
      );
    })
    .sort(backToFront);
}

// Filter selected roots, excluding invisible items and guides.
export function getVisiblePaintTargets(roots) {
  return roots.filter((item) => item.visible && !item.guide);
}

// A clip mask hides paint outside its boundary. Operations that flatten
// artwork into a new region would expose that hidden paint. The painting
// layer itself is clipped by Scratch's canvas and is not part of the artwork.
export function assertUnclipped(item, paper) {
  for (let parent = item; parent && !(parent instanceof paper.Layer); parent = parent.parent) {
    if (parent.clipMask || parent.clipped) {
      throw new PaintOperationError("unsupported-paint", "Artwork uses a clipping mask");
    }
  }
}

// Descend through nested groups to the shapes they contain. Keep compound
// paths intact so the Boolean operations can preserve their holes.
export function getLeafPaths(item, paper) {
  assertUnclipped(item, paper);
  return item instanceof paper.Group ? item.children.flatMap((c) => getLeafPaths(c, paper)) : [item];
}
