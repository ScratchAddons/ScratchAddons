import { roundCorner, section } from "./curve-math.js";

const EPS = 1e-6;

// Find where two growing arcs touch the same side. If a short outer edge
// stops one corner first, its neighbour can use the remaining length.
function sharedContact(paper, side, first, second) {
  if (side.to === side.from) return side.from;
  const a = first.corner;
  const b = second.corner;
  if (first.left.isStraight() && first.right.isStraight() && second.left.isStraight() && second.right.isStraight()) {
    const visible = section(paper, side.base, side.from, side.to);
    const available = visible.length;
    const roomA = (a.maxRadius - a.startRadius) / a.tanHalfAngle;
    const roomB = (b.maxRadius - b.startRadius) / b.tanHalfAngle;
    if (roomA + roomB < available) return null;
    // Each radius grows by the same amount, but a sharper corner consumes more
    // of the shared edge for each unit of radius. Split the edge in that proportion.
    const balanced = (available * b.tanHalfAngle) / (a.tanHalfAngle + b.tanHalfAngle);
    const distance = Math.min(available, Math.max(0, available - roomB, Math.min(roomA, balanced)));
    return side.from + (side.to - side.from) * visible.getTimeAt(distance);
  }

  const fitAt = (edit, delta) => {
    edit.maximum ??= roundCorner(paper, edit, edit.corner.maxRadius);
    const radius = edit.corner.startRadius + delta;
    return radius >= edit.maximum.radius ? edit.maximum : roundCorner(paper, edit, radius);
  };
  const positions = (delta) => {
    const out = fitAt(first, delta);
    const into = fitAt(second, delta);
    return [
      out.radius > a.startRadius ? a.rightTip + (first.end - a.rightTip) * out.to : side.from,
      into.radius > b.startRadius ? second.start + (b.leftTip - second.start) * into.from : side.to,
    ];
  };
  let low = 0;
  let high = Math.max(a.maxRadius - a.startRadius, b.maxRadius - b.startRadius);
  const [furthestA, furthestB] = positions(high);
  if (furthestA < furthestB) return null;
  // Both positions are in the original cubic's parameter space. Bisect the
  // common radius change until the two tangent points reach each other.
  for (let i = 0; i < 28; i++) {
    const mid = (low + high) / 2;
    const [from, to] = positions(mid);
    if (from < to) low = mid;
    else high = mid;
  }
  const [from, to] = positions(high);
  return (from + to) / 2;
}

// Compute shared-side limits once using the geometry captured at mouse-down.
export function prepareDrag(model, moving) {
  const { paper, sides, segments } = model;
  const n = segments.length;
  const roundings = model.corners.filter((c) => c.isArc && !c.rough);
  const afterRounding = new Set(roundings.map((c) => (c.segIndex + 1) % n));
  const beforeRounding = new Set(roundings.map((c) => (c.segIndex + n - 1) % n));
  const edits = moving.map((corner) => {
    const leftIndex = (corner.segIndex + n - 1) % n;
    const rightIndex = (corner.segIndex + Number(corner.isArc)) % n;
    const incoming = sides[leftIndex];
    const outgoing = sides[rightIndex];
    return {
      corner,
      leftIndex,
      rightIndex,
      start: incoming.from,
      end: outgoing.to,
      left: section(paper, incoming.base, incoming.from, corner.leftTip),
      right: section(paper, outgoing.base, corner.rightTip, outgoing.to),
      meetLeft: afterRounding.has(leftIndex),
      meetRight: beforeRounding.has(rightIndex),
    };
  });
  // Two consecutive corner handles can have smooth anchors between them. Only
  // limit corners against one another if they trim opposite ends of the same side.
  const starts = new Map(edits.map((edit) => [edit.rightIndex, edit]));
  const shared = [];
  for (const second of edits) {
    const first = starts.get(second.leftIndex);
    if (!first) continue;
    first.meetRight = second.meetLeft = true;
    shared.push({ first, second, side: sides[second.leftIndex] });
  }
  // Measure all contacts before shortening any side. A corner may share both its sides.
  const contacts = shared.map(({ first, second, side }) => sharedContact(paper, side, first, second));
  shared.forEach(({ first, second, side }, i) => {
    const t = contacts[i];
    if (t === null) return;
    first.end = second.start = t;
    first.right = section(paper, side.base, first.corner.rightTip, t);
    second.left = section(paper, side.base, t, second.corner.leftTip);
  });
  return edits;
}

// Rebuild each preview from the starting outline so reversing the drag can restore it exactly.
export function applyDrag(model, edits) {
  const { paper, path, segments, sides, selection } = model;
  const n = segments.length;
  // Each original anchor has an entry and exit segment. Rounding splits the
  // pair, and unrounding joins two anchors back into one, including across Z.
  const entry = segments.map((s) => s.clone());
  const exit = entry.slice();
  const selectionBySegment = new Map(entry.map((s, i) => [s, selection[i]]));
  const cuts = sides.map((s) => ({ from: s.from, to: s.to }));
  const replacedArcs = new Set();
  const newArcs = new Map();

  for (const edit of edits) {
    const { corner, leftIndex, rightIndex, start, end } = edit;
    if (Math.abs(corner.radius - corner.startRadius) <= EPS) continue;
    const fit = roundCorner(paper, edit, corner.radius);
    // A hand-shaped bend can already be larger than a circle that fits.
    // Pulling outward at that limit should leave the original drawing intact.
    if (corner.radius > corner.startRadius && fit.radius <= corner.startRadius) {
      corner.radius = corner.startRadius;
      continue;
    }
    corner.radius = fit.radius;
    if (Math.abs(corner.radius - corner.startRadius) <= EPS) continue;
    cuts[leftIndex].to = start + (corner.leftTip - start) * fit.from;
    cuts[rightIndex].from = corner.rightTip + (end - corner.rightTip) * fit.to;
    const i = corner.segIndex;
    if (corner.isArc) replacedArcs.add(i);
    const a = entry[i];
    // On a closed path, an existing arc starting at the last anchor ends at anchor zero.
    const bIndex = (i + Number(corner.isArc)) % n;
    if (fit.arc) {
      const b = corner.isArc ? exit[bIndex] : new paper.Segment();
      a.point = fit.arc.point1;
      a.handleOut = fit.arc.handle1;
      b.point = fit.arc.point2;
      b.handleIn = fit.arc.handle2;
      exit[bIndex] = b;
      if (!corner.isArc) selectionBySegment.set(b, selection[i]);
      newArcs.set(corner, a);
    } else {
      a.point = corner.origCorner;
      if (corner.isArc) {
        selectionBySegment.set(a, selection[i] | selection[bIndex]);
        entry[bIndex] = exit[bIndex] = a;
      }
    }
  }
  const hasChanges = newArcs.size > 0 || replacedArcs.size > 0;
  if (!hasChanges) {
    if (model.hasPreview) {
      path.segments = model.original.map((s) => s.clone());
      path.segments.forEach((s, i) => {
        s.selection = model.originalSelection[i];
      });
      model.remember(model.previous);
      model.hasPreview = false;
    }
    return;
  }
  model.hasPreview = true;
  const output = [...new Set(entry.flatMap((segment, i) => [segment, exit[i]]))];
  // SVG closes a path with Z. Keep a collapsed straight edge inside the
  // path data so Paper can still distinguish its two corners after import.
  if (
    path.closed &&
    output[0].point.equals(output.at(-1).point) &&
    output[0].handleIn.isZero() &&
    output.at(-1).handleOut.isZero()
  ) {
    output.push(output.shift());
  }
  const indices = new Map(output.map((segment, i) => [segment, i]));

  const saved = { sides: [], arcs: [] };
  for (let i = 0; i < sides.length; i++) {
    if (replacedArcs.has(i)) continue;
    const side = sides[i];
    const { from, to } = cuts[i];
    const a = exit[i];
    const b = entry[(i + 1) % n];
    if (from !== side.from || to !== side.to) {
      const part = section(paper, side.base, from, to);
      a.handleOut = side.straight ? null : part.handle1;
      b.handleIn = side.straight ? null : part.handle2;
    }
    saved.sides[indices.get(a)] = { ...side, from, to };
  }

  path.segments = output;
  output.forEach((s, i) => {
    path.segments[i].selection = selectionBySegment.get(s);
  });
  for (const corner of model.corners) {
    const a = newArcs.get(corner) || (corner.isArc && !replacedArcs.has(corner.segIndex) && entry[corner.segIndex]);
    if (!a) continue;
    const i = indices.get(a);
    saved.arcs[i] = {
      visible: path.curves[i].values,
      tip: corner.origCorner,
      radius: corner.radius,
      rough: !newArcs.has(corner) && corner.rough,
      leftTip: corner.leftTip,
      rightTip: corner.rightTip,
      left: sides[(corner.segIndex + n - 1) % n].base,
      right: sides[(corner.segIndex + Number(corner.isArc)) % n].base,
    };
  }
  saved.sides.forEach((s, i) => {
    s.visible = path.curves[i].values;
  });
  model.remember(saved);
}
