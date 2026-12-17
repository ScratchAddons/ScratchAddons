import { fitRadius, lineIntersection, recoverTip, section } from "./curve-math.js";

const EPS = 1e-6;
// Within about 11 degrees of a straight join or a reversal, there is no stable corner bisector.
const COLLINEAR_COSINE = 0.98;

// Geometry in this cache is only a shortcut for exact reversal in the editor.
// Imported paths, undo and native Reshape edits all go through the same scan.
const history = new WeakMap();
const sameCurve = (a, b) => a && a.every((v, i) => Math.abs(v - b[i]) < 1e-9);

function readSide(curve, saved) {
  if (saved && sameCurve(saved.visible, curve.values)) return saved;
  const base = curve.clone();
  const straight = !base.hasHandles();
  let to = 1;
  if (straight) {
    // Uniform line parameters can be extended in either direction. At maximum
    // rounding older costumes can contain a zero-length line between two arcs.
    let direction = base.point2.subtract(base.point1);
    if (direction.length < EPS) {
      direction = curve.segment1.handleIn.multiply(-1).normalize();
      if (!direction.length) direction = curve.segment2.handleOut.normalize();
      base.point2 = base.point1.add(direction);
      to = 0;
    }
    base.handle1 = direction.divide(3);
    base.handle2 = direction.divide(-3);
  }
  return { base, from: 0, to, straight, visible: curve.values };
}

function describeCorner(paper, path, index, left, right, { tip, leftTip, rightTip, radius, rough = false }, arc) {
  const incoming = section(paper, left.base, left.from, leftTip);
  const outgoing = section(paper, right.base, rightTip, right.to);
  if (Math.min(incoming.length, outgoing.length) < EPS) return null;
  // Both directions point away from the tip. A dot product near +1 is a spike;
  // near -1 the sides continue straight through and the bisector vanishes.
  let u = incoming.getTangentAtTime(1).multiply(-1);
  let v = outgoing.getTangentAtTime(0);
  if (
    radius > 0 &&
    Math.abs(u.dot(v)) > COLLINEAR_COSINE &&
    (incoming.handle2.length < 0.01 * incoming.length || outgoing.handle1.length < 0.01 * outgoing.length)
  ) {
    // SVG rounding can leave a tiny, unreliable handle at a recovered cusp.
    // Otherwise trust the sides: a smooth outline like the cat's chin has no corner here.
    u = arc.handle1.normalize(-1);
    v = arc.handle2.normalize(-1);
  }
  const cosine = u.dot(v);
  if (Math.abs(cosine) > COLLINEAR_COSINE) return null;
  const angle = Math.acos(cosine) / 2;
  const corner = {
    pathItem: path,
    segIndex: index,
    isArc: radius > 0,
    origCorner: tip,
    rough,
    leftTip,
    rightTip,
    radius,
    startRadius: radius,
    selected: false,
    bisector: u.add(v).normalize(),
    sinHalfAngle: Math.sin(angle),
    tanHalfAngle: Math.tan(angle),
    turnSign: Math.sign(v.cross(u)),
    // On straight sides the tangent point is radius / tan(half-angle) from the tip.
    // On curved sides this gives a starting bound; the tangent fit checks what fits.
    maxRadius: Math.max(radius, Math.min(incoming.length, outgoing.length) * Math.tan(angle)),
  };
  // Curved sides can intersect facing the other way. Rounding that corner
  // would flip the visible bend inside out as soon as its handle moved.
  if (arc && corner.turnSign !== Math.sign(arc.getTangentAtTime(0).cross(arc.getTangentAtTime(1)))) return null;
  // An inferred freehand rounding must fit at its starting radius. Otherwise
  // the first small drag can jump to a much smaller circle.
  if (rough && !fitRadius(paper, { corner, left: incoming, right: outgoing }, radius)) return null;
  return corner;
}

function roundedCorner(paper, path, i, arc, left, right, saved) {
  // A rounded corner occupies one cubic between two anchors. Its tangents
  // point along the adjoining sides toward and away from the original corner.
  const h1 = arc.handle1.length;
  const h2 = arc.handle2.length;
  if (Math.min(h1, h2) < EPS) return null;
  const sameSides = saved && saved.left === left.base && saved.right === right.base;
  if (sameSides && sameCurve(saved.visible, arc.values)) {
    return describeCorner(paper, path, i, left, right, saved, arc);
  }

  const arcIn = arc.getTangentAtTime(0);
  const arcOut = arc.getTangentAtTime(1);
  // At maximum rounding the endpoints of a shared side can coincide. Its chord
  // then has no direction, but the stored side still supplies its tangent.
  const incoming = left.from === left.to ? left.base.getTangentAtTime(0) : arc.previous.getTangentAtTime(1);
  const outgoing = right.from === right.to ? right.base.getTangentAtTime(0) : arc.next.getTangentAtTime(0);
  if (incoming.dot(arcIn) < 0.9 || outgoing.dot(arcOut) < 0.9) return null;

  const tip = lineIntersection(arc.point1, arcIn, arc.point2, arcOut);
  if (!tip) return null;
  // A circular fillet has equal tangent distances. Accept some asymmetry after a hand edit.
  const d1 = tip.subtract(arc.point1).dot(arcIn);
  const d2 = arc.point2.subtract(tip).dot(arcOut);
  if (Math.min(d1, d2) <= EPS || Math.min(d1, d2) < 0.55 * Math.max(d1, d2)) return null;
  const angle = Math.acos(Math.max(-1, Math.min(1, -arcIn.dot(arcOut))));
  // The tangent distance d is measured along each ray from the tip. For a circle,
  // r = d * tan(half-angle). Average the two distances for a hand-edited rounding.
  const radius = ((d1 + d2) / 2) * Math.tan(angle / 2);
  const expected = (4 / 3) * radius * Math.tan((Math.PI - angle) / 4);
  // Allow an artist to pull a handle or move an anchor on a rounded corner.
  // Highly asymmetric curves and curves turning back on themselves stay artwork.
  if (Math.min(h1, h2) < 0.15 * expected || Math.max(h1, h2) > 1.9 * expected) return null;

  // Four cubic quarters of an ellipse can each look exactly like a fillet.
  // A smooth continuation of the same curvature on both ends provides no
  // evidence of a distinct corner to unround.
  if (!left.straight && !right.straight) {
    const prev = arc.previous;
    const next = arc.next;
    const continuous = (a, b) => Math.abs(a - b) <= 0.25 * Math.max(Math.abs(a), Math.abs(b), EPS);
    if (
      continuous(prev.getCurvatureAtTime(1), arc.getCurvatureAtTime(0)) &&
      continuous(arc.getCurvatureAtTime(1), next.getCurvatureAtTime(0))
    )
      return null;
  }
  const restored = sameSides ? saved : recoverTip(left, right, tip);
  if (!restored) return null;
  const rough =
    Math.max(Math.abs(h1 / expected - 1), Math.abs(h2 / expected - 1), Math.abs(d1 / d2 - 1)) > 0.12 ||
    incoming.dot(arcIn) < 0.995 ||
    outgoing.dot(arcOut) < 0.995;
  return describeCorner(paper, path, i, left, right, { ...restored, radius, rough }, arc);
}

// Rounding relative SVG coordinates can leave a microscopic closing line
// between what were two halves of a smooth join. Read it as one anchor.
function readOutline(paper, path) {
  const seam = path.lastCurve;
  if (!path.closed || path.segments.length < 4 || seam.hasHandles() || seam.length === 0 || seam.length > 0.0001)
    return path;
  if (seam.previous.getTangentAtTime(1).dot(seam.next.getTangentAtTime(0)) < 0.999) return path;
  const outline = new paper.Path({ segments: path.segments.slice(0, -1), closed: true, insert: false });
  outline.firstSegment.handleIn = path.lastSegment.point
    .add(path.lastSegment.handleIn)
    .subtract(outline.firstSegment.point);
  return outline;
}

// Snapshot the source curves and native selection before building any drag preview.
// A sharp corner uses one anchor. A recognised rounding uses two consecutive anchors.
export function inspectPath(paper, path) {
  const outline = readOutline(paper, path);
  const n = outline.segments.length;
  const previous = history.get(path);
  const sides = outline.curves.map((c, i) => readSide(c, previous?.sides[i]));
  const segments = outline.segments.map((s) => s.clone());
  const selection = path.segments.map((s) => s.selection);
  const original = outline !== path ? path.segments.map((s) => s.clone()) : segments;
  const model = {
    paper,
    path,
    sides,
    segments,
    selection: selection.slice(0, n),
    original,
    originalSelection: selection,
    previous,
    remember: (geometry) => history.set(path, geometry),
    corners: [],
    hasPreview: false,
  };
  if (outline !== path) model.selection[0] |= selection[n];
  if (n < 3) return model;
  // Open endpoints have only one side. A rounded corner also needs its second
  // anchor inside this range; only a closed outline can wrap back to index zero.
  const start = path.closed ? 0 : 1;
  const end = path.closed ? n : n - 1;
  const candidates = [];
  for (let i = start; i < (path.closed ? end : end - 1); i++) {
    const b = (i + 1) % n;
    const corner = roundedCorner(
      paper,
      path,
      i,
      outline.curves[i],
      sides[(i + n - 1) % n],
      sides[b],
      previous?.arcs[i]
    );
    if (corner) candidates.push(corner);
  }
  // If two cubics could be a rounding, give the circular one first claim on
  // the shared anchor. Its hand-shaped neighbour is often part of the side.
  candidates.sort((a, b) => Number(a.rough) - Number(b.rough));
  const used = new Set();
  for (const corner of candidates) {
    const i = corner.segIndex;
    const b = (i + 1) % n;
    if (used.has(i) || used.has(b)) continue;
    model.corners.push(corner);
    used.add(i);
    used.add(b);
  }
  for (let i = start; i < end; i++) {
    if (used.has(i)) continue;
    const left = sides[(i + n - 1) % n];
    const right = sides[i];
    const corner = describeCorner(paper, path, i, left, right, {
      tip: segments[i].point.clone(),
      leftTip: left.to,
      rightTip: right.from,
      radius: 0,
    });
    if (corner) model.corners.push(corner);
  }
  return model;
}
