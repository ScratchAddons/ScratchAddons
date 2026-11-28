// ── Degenerate detection ───────────────────────────────────────────────
// Checks whether a path is effectively empty — a zero-area sliver or a
// single-point artefact left over from a boolean op.
const isDegenerate = (r) => {
  if (!r) return true;
  if (r.children) {
    // CompoundPath: degenerate if every child is degenerate.
    return r.children.length === 0 || r.children.every(isDegenerate);
  }
  // A single cubic can enclose paint. Test area against floating-point
  // precision at this contour's scale; counting anchors also rejects lenses.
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

// ── Style helpers ──────────────────────────────────────────────────────
// Snapshots an item's fill and stroke style. Boolean ops in paper.js reliably
// lose style information, so we save before and restore after every operation.
export const cloneStyle = (src) => ({
  fillColor: src.fillColor ? src.fillColor.clone() : null,
  strokeColor: src.strokeColor ? src.strokeColor.clone() : null,
  strokeWidth: src.strokeWidth,
  strokeJoin: src.strokeJoin,
  strokeCap: src.strokeCap,
  miterLimit: src.miterLimit,
});

// Restores a previously snapshotted style onto an item.
export const applyStyle = (dst, style) => {
  dst.fillColor = style.fillColor;
  dst.strokeColor = style.strokeColor;
  dst.strokeWidth = style.strokeWidth;
  dst.strokeJoin = style.strokeJoin;
  dst.strokeCap = style.strokeCap;
  dst.miterLimit = style.miterLimit;
};

// ── Path normalisation ─────────────────────────────────────────────────
// Fixes paths that Scratch stores as open but should be closed (e.g. circles
// whose last point sits on top of the first). Boolean ops treat open and
// closed paths differently, so we close them before operating.
export const preprocessPaths = (items, paper) => {
  for (const item of items) {
    if (!(item instanceof paper.Path || item instanceof paper.CompoundPath)) continue;
    const paths = item instanceof paper.CompoundPath ? item.children.slice() : [item];
    for (const path of paths) {
      if (!path.closed && path.segments.length >= 2) {
        const first = path.segments[0];
        const last = path.segments[path.segments.length - 1];
        if (first.point.getDistance(last.point) < 0.01) {
          first.handleIn = last.handleIn;
          last.remove();
          path.closed = true;
        }
      }
    }
  }
};

// ── Selection helpers ──────────────────────────────────────────────────
// Returns the selected closed paths and compound paths on the painting layer,
// sorted back-to-front. Includes Scratch's pseudo-open circles.
export function getPaintingSelected(paper) {
  return paper.project.selectedItems.filter(item =>
    item.layer?.data?.isPaintingLayer && !(item.parent instanceof paper.CompoundPath) &&
    (item instanceof paper.Shape || item instanceof paper.PointText || item instanceof paper.CompoundPath ||
      (item instanceof paper.Path && (item.closed || (item.segments.length >= 2 &&
        item.firstSegment.point.getDistance(item.lastSegment.point) < 0.01))))
  ).sort((a, b) => a.isBelow(b) ? -1 : a.isAbove(b) ? 1 : 0);
}

// Operate on selected roots. A compound's paths and a selected group's
// children already belong to the selected root.
export function getTopLevelSelected(paper) {
  const selected = new Set(paper.project.selectedItems);
  return [...selected].filter(item => {
    if (!item.layer?.data?.isPaintingLayer || item.parent instanceof paper.CompoundPath) return false;
    for (let p = item.parent; p; p = p.parent) if (selected.has(p)) return false;
    return item instanceof paper.Path || item instanceof paper.CompoundPath || item instanceof paper.Group ||
      item instanceof paper.Shape || item instanceof paper.PointText;
  }).sort((a, b) => a.isBelow(b) ? -1 : a.isAbove(b) ? 1 : 0);
}

export function getLeafPaths(item, paper) {
  if (item.clipMask || item.clipped) throw Error("unsupported-paint");
  return item instanceof paper.Group ? item.children.flatMap(c => getLeafPaths(c, paper)) : [item];
}
