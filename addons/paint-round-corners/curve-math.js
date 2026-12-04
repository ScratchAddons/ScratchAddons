// Cubic sides are kept in their original parameter space so two corners can trim
// opposite ends of the same curve without moving the artwork between them.
const EPS = 1e-8;
// Fraction of a cubic's parameter interval retained so its shape survives SVG rounding.
const MIN_CURVE_REMAINDER = 0.075;

// Intersect two infinite tangent lines. Parallel directions give no unique corner tip.
export function lineIntersection(p, u, q, v) {
  const det = u.cross(v);
  return Math.abs(det) > EPS ? p.add(u.multiply(q.subtract(p).cross(v) / det)) : null;
}

// Paper's getPart() only trims inside [0, 1]. Unrounding an imported corner
// can also require continuing its two surviving cubics beyond their endpoints.
function evaluate(curve, t) {
  const a = curve.point1;
  const d = curve.point2;
  // At maximum radius the remaining line can be a few SVG decimals long.
  // Linear evaluation stays accurate even far outside that tiny interval.
  if (curve.isLinear()) {
    const derivative = d.subtract(a);
    return { point: a.add(derivative.multiply(t)), derivative };
  }
  const b = a.add(curve.handle1);
  const c = d.add(curve.handle2);
  const mix = (p, q) => p.add(q.subtract(p).multiply(t));
  const left = mix(mix(a, b), mix(b, c));
  const right = mix(mix(b, c), mix(c, d));
  return { point: mix(left, right), derivative: right.subtract(left).multiply(3) };
}

// Return the cubic over [start, end] in the source curve's parameter space.
export function section(paper, curve, start, end) {
  if (start === 0 && end === 1) return curve;
  if (start >= 0 && end <= 1 && start < end) return curve.getPart(start, end);
  const a = evaluate(curve, start);
  const b = evaluate(curve, end);
  const scale = (end - start) / 3;
  return new paper.Curve(a.point, a.derivative.multiply(scale), b.derivative.multiply(-scale), b.point);
}

// Find the nearby intersection of two parametric curves. Stay on the local
// branch: a distant intersection on a looping Bézier belongs to another bend.
function meet(atA, atB, a, b, [minA, maxA], [minB, maxB], tolerance = 1e-6) {
  for (let i = 0; i < 24; i++) {
    const p = atA(a);
    const q = atB(b);
    const gap = q.subtract(p);
    if (gap.length < 1e-6) return [a, b];
    const step = 1e-5;
    const slope = (at, t, min, max) => {
      const lo = Math.max(min, t - step);
      const hi = Math.min(max, t + step);
      return at(hi)
        .subtract(at(lo))
        .divide(hi - lo);
    };
    const u = slope(atA, a, minA, maxA);
    const v = slope(atB, b, minB, maxB);
    const det = u.cross(v);
    if (Math.abs(det) < EPS) break;
    const da = gap.cross(v) / det;
    const db = gap.cross(u) / det;
    let improved = false;
    for (let f = 1; f >= 1 / 128; f /= 2) {
      const nextA = Math.max(minA, Math.min(maxA, a + f * da));
      const nextB = Math.max(minB, Math.min(maxB, b + f * db));
      if (atA(nextA).getDistance(atB(nextB)) >= gap.length) continue;
      a = nextA;
      b = nextB;
      improved = true;
      break;
    }
    if (!improved) break;
  }
  return atA(a).getDistance(atB(b)) <= tolerance ? [a, b] : null;
}

// Extend adjoining sides toward their tangent intersection to recover an imported corner.
export function recoverTip(left, right, guess) {
  const a = left.to;
  const b = right.from;
  const endA = evaluate(left.base, a);
  const endB = evaluate(right.base, b);
  const extraA = guess.getDistance(endA.point) / Math.max(EPS, endA.derivative.length);
  const extraB = guess.getDistance(endB.point) / Math.max(EPS, endB.derivative.length);
  const span = endA.point.getDistance(endB.point);
  const pair = meet(
    (t) => evaluate(left.base, t).point,
    (t) => evaluate(right.base, t).point,
    a + extraA,
    b - extraB,
    [a, a + 3 * extraA + EPS],
    [b - 3 * extraB - EPS, b],
    span * 0.001
  );
  if (!pair) return null;
  const tip = evaluate(left.base, pair[0]).point;
  if (tip.getDistance(guess) > span) return null;
  return { tip, leftTip: pair[0], rightTip: pair[1] };
}

// Intersect the offset sides to locate a circle tangent to both. Return null if it cannot fit.
export function fitRadius(paper, { left, right, corner, meetLeft, meetRight }, radius) {
  const side = corner.turnSign;
  const offset = (curve, t) => curve.getPointAtTime(t).add(curve.getNormalAtTime(t).multiply(-side * radius));
  const distance = radius / corner.tanHalfAngle;
  const straight = left.isStraight() && right.isStraight();
  if (straight && distance > Math.min(left.length, right.length) + EPS) return null;
  const a = left.getTimeAt(Math.max(0, left.length - distance));
  const b = right.getTimeAt(Math.min(right.length, distance));
  // A straight side can be restored from its direction alone. A curved side
  // needs a surviving piece: SVG rounds its coordinates when saving, and a
  // vanishingly short cubic no longer describes the original bend reliably.
  // Adjacent roundings may consume their shared side completely.
  const minLeft = meetLeft || left.isStraight() ? 0 : MIN_CURVE_REMAINDER;
  const maxRight = meetRight || right.isStraight() ? 1 : 1 - MIN_CURVE_REMAINDER;
  const times = straight
    ? [a, b]
    : meet(
        (t) => offset(left, t),
        (t) => offset(right, t),
        Math.max(minLeft, a),
        Math.min(maxRight, b),
        [minLeft, 1],
        [0, maxRight]
      );
  if (!times) return null;
  // The radius search approaches contact numerically. Snap the last fraction
  // of the shared side so the two arcs use the exact same tangent point.
  const from = meetLeft && times[0] < 1e-7 ? 0 : times[0];
  const to = meetRight && times[1] > 1 - 1e-7 ? 1 : times[1];
  const u = left.getTangentAtTime(from);
  const v = right.getTangentAtTime(to);
  const turn = Math.atan2(u.cross(v), u.dot(v));
  if (side * turn <= 0 || Math.abs(turn) > Math.PI - 0.01) return null;
  // Cubic approximation of a circular arc: both handles have the same length
  // and follow the side tangents, so neither join introduces a kink.
  const h = (4 / 3) * radius * Math.tan(Math.abs(turn) / 4);
  const arc = new paper.Curve(left.getPointAtTime(from), u.multiply(h), v.multiply(-h), right.getPointAtTime(to));
  return { from, to, arc, radius };
}

// A circle fits where both sides have the same centre at the requested normal
// distance. At a tight bend or an adjacent edit, stop at the last radius that fits.
export function roundCorner(paper, edit, requested) {
  const { left, right, corner } = edit;
  const sharp = { from: 1, to: 0, arc: null, radius: 0 };
  // On straight sides the tangent distance is exact. Clamp before solving so
  // fully rounded neighbours can meet at exactly the same point.
  if (left.isStraight() && right.isStraight()) {
    requested = Math.min(requested, Math.min(left.length, right.length) * corner.tanHalfAngle);
  }
  if (requested < 1e-5) return sharp;
  const fit = fitRadius(paper, edit, requested);
  if (fit) return fit;
  let best = sharp;
  let high = requested;
  const iterations = edit.meetLeft || edit.meetRight ? 28 : 20;
  for (let i = 0; i < iterations; i++) {
    const mid = (best.radius + high) / 2;
    const trial = fitRadius(paper, edit, mid);
    if (trial) best = trial;
    else high = mid;
  }
  return best;
}
