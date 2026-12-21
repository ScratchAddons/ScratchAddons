import { completeOffsetFrame, createFillJob, createStrokeJob } from "./vector-offset-service.js";
import { assertUnclipped } from "./paper-helpers.js";
import { PaintOperationError } from "./paint-errors.js";

// Place one result behind the backmost selected branch of the common parent.
export function insertionAnchor(roots) {
  let parent = roots[0].parent;
  while (parent && !roots.every((item) => item.isDescendant(parent))) parent = parent.parent;
  if (!parent) throw new Error("Selected shapes have no common parent");
  const branches = roots.map((item) => {
    while (item.parent !== parent) item = item.parent;
    return item;
  });
  return branches.reduce((bottom, item) => (item.index < bottom.index ? item : bottom));
}

// Return the multiplier from the item's stroke width to canvas units.
// The Worker takes one width, so the two transform axes must be equally
// long and perpendicular. The small tolerance allows for rounding in rotations.
function strokeScale(item) {
  const m = item.globalMatrix;
  // A non-scaling stroke is drawn in view coordinates, so the item's
  // transform alone cannot tell us its width in the Worker coordinates.
  if (!item.strokeScaling)
    throw new PaintOperationError("unsupported-paint", "Non-scaling stroke cannot use a scaled canvas width");
  const x = Math.hypot(m.a, m.b);
  const y = Math.hypot(m.c, m.d);
  if (!x || Math.abs(x - y) > 1e-7 * x || Math.abs(m.a * m.c + m.b * m.d) > 1e-7 * x * y) {
    throw new PaintOperationError("unsupported-paint", "Stroke has a nonuniform or collapsed transform");
  }
  return x;
}

function isPainted(color) {
  if (!color || color.alpha === 0) return false;
  // Vector geometry alone cannot tell where a gradient fades into transparency.
  if (color.gradient && color.gradient.stops.some((stop) => stop.color.alpha === 0))
    throw new PaintOperationError("unsupported-paint", "Gradient includes transparent stops");
  return true;
}

// Paper draws the actual browser font, including its stroke, alignment and line
// spacing. Capture it once in project coordinates and trace that paint in the Worker.
function captureText(item, hasFill, hasStroke) {
  const mask = item.clone(false);
  mask.matrix = item.globalMatrix;
  mask.opacity = 1;
  mask.fillColor = hasFill ? "black" : null;
  mask.strokeColor = hasStroke ? "black" : null;
  const bounds = mask.drawnBounds.unite(mask.bounds).expand(4);
  const origin = bounds.topLeft.floor();
  const size = bounds.bottomRight.ceil().subtract(origin);
  // Limit the number of pixels read from the text raster and sent to the
  // Worker. A clear rim lets it trace closed letter outlines and holes.
  const scale = Math.min(2, 1536 / Math.max(size.x, size.y), Math.sqrt(500000 / (size.x * size.y)));
  const raster = mask.rasterize(72 * scale, false, bounds);
  return { canvas: raster.canvas, scale, origin: { x: origin.x, y: origin.y } };
}

// The slider must be able to offset the whole silhouette in one Worker job.
function fitsOffsetJob(contours) {
  return contours.length <= 32 && contours.reduce((n, p) => n + p.curves.length, 0) <= 256;
}

export async function traceTextContours(item, { hasFill, hasStroke }, service, remaining) {
  remaining();
  const { canvas, scale, origin } = captureText(item, hasFill, hasStroke);
  for (const divisor of [1, 2, 3]) {
    let sample = canvas;
    if (divisor > 1) {
      // Resample the same ink so font hinting cannot move letters on a retry.
      sample = document.createElement("canvas");
      sample.width = Math.ceil(canvas.width / divisor);
      sample.height = Math.ceil(canvas.height / divisor);
      sample.getContext("2d").drawImage(canvas, 0, 0, canvas.width / divisor, canvas.height / divisor);
    }
    const { width, height } = sample;
    if (width < 2 || height < 2) return [];
    const alpha = sample.getContext("2d").getImageData(0, 0, width, height).data;
    const result = await service.tracePaint({ alpha, width, height, origin, scale: scale / divisor }, remaining());
    if (result.status === "complete") {
      if (fitsOffsetJob(result.paths)) return result.paths;
    } else if (result.status !== "budget-exceeded")
      throw new PaintOperationError("paint-incomplete", `Text trace: ${result.status}`);
  }
  throw new PaintOperationError("budget-exceeded", "Text trace exceeds the geometry budget");
}

/** Normalize each fill with its own fill rule, expand strokes, then union their
 * consistently oriented regions. All topology and curve fitting run in the Worker. */
export async function paintedUnion(paper, roots, service, { forSticker = false, budgetMs = 500 } = {}) {
  const end = performance.now() + budgetMs;
  function remaining() {
    const ms = end - performance.now();
    if (ms <= 0) throw new PaintOperationError("budget-exceeded");
    return ms;
  }
  const fills = [],
    strokes = [],
    lettering = [];
  let count = 0,
    color = null,
    curves = 0;
  let unpainted = false;
  function collect(item) {
    if (++count > 256) throw new PaintOperationError("budget-exceeded", "Too many artwork items");
    remaining();
    if (!item.visible || !item.opacity) {
      if (!forSticker) throw new PaintOperationError("unsupported-paint", "Selected artwork is hidden");
      return;
    }
    assertUnclipped(item, paper);
    if (item.blendMode !== "normal")
      throw new PaintOperationError("unsupported-paint", "Artwork uses a blend mode other than normal");
    if (item instanceof paper.Group) {
      for (const child of item.children) collect(child);
      return;
    }
    const text = item instanceof paper.PointText;
    const shape = item instanceof paper.Shape;
    if (!(shape || item instanceof paper.Path || item instanceof paper.CompoundPath || (forSticker && text))) {
      throw new PaintOperationError("unsupported-paint", `Cannot capture paint from ${item.className}`);
    }
    const hasFill = isPainted(item.fillColor);
    const hasStroke = item.strokeWidth > 0 && isPainted(item.strokeColor);
    if (text && !item.content.trim()) return;
    if (hasStroke && item.dashArray?.length)
      throw new PaintOperationError("unsupported-paint", "The stroke contains dashes");
    if (!color && (hasFill || hasStroke)) color = (hasFill ? item.fillColor : item.strokeColor).clone();

    if (text) {
      if (hasFill || hasStroke) lettering.push({ key: count, item, hasFill, hasStroke });
      return;
    }
    const path = shape ? item.toPath(false) : item;
    for (const part of path instanceof paper.CompoundPath ? path.children : [path]) {
      curves += part.segments.length;
      if (curves > 2048) throw new PaintOperationError("budget-exceeded", "Too many path segments");
    }
    // A sticker keeps its source. A painted Unite would otherwise delete an
    // unpainted but editable path without including it in the result.
    if (!hasFill && !hasStroke && !forSticker) unpainted = true;
    const parent = shape ? item.parent : null;
    const options = { fit: "simple", tolerance: 0.1 };
    if (hasFill) fills.push(createFillJob(paper, count, path, options, parent));
    if (hasStroke) {
      const width = item.strokeWidth * strokeScale(item);
      const strokeOptions = { ...options, join: item.strokeJoin, cap: item.strokeCap, miterLimit: item.miterLimit };
      strokes.push(createStrokeJob(paper, count, path, width, strokeOptions, parent));
    }
  }
  for (const root of roots) collect(root);
  if (!fills.length && !strokes.length && !lettering.length) return null;
  if (unpainted) throw new PaintOperationError("unsupported-paint", "Selection contains unpainted editable paths");
  const byLeaf = new Map();
  function completedPaths(entries, jobs) {
    const map = completeOffsetFrame(jobs, entries);
    return jobs.map(({ key }) => map.get(key).result.paths);
  }
  function accept(entries, jobs) {
    completedPaths(entries, jobs).forEach((paths, i) => {
      const key = jobs[i].key;
      byLeaf.set(key, [...(byLeaf.get(key) ?? []), ...paths]);
    });
  }
  for (const text of lettering) {
    const contours = await traceTextContours(text.item, text, service, remaining);
    if (!contours.length) continue;
    // The alpha trace already orients glyph boundaries and counters. It can
    // feed the slider directly when there is no other artwork to union.
    if (lettering.length === 1 && !fills.length && !strokes.length) {
      return { path: { contours, fillRule: "nonzero" }, color };
    }
    byLeaf.set(text.key, contours);
  }
  if (fills.length) accept(await service.requestCommit(fills, remaining()), fills);
  if (strokes.length) accept(await service.requestStrokeCommit(strokes, remaining()), strokes);
  let regions = [...byLeaf.values()].filter((paths) => paths.length);
  if (!regions.length) return null;
  // Union pairs first so overlapping details disappear before a larger group hits the curve limit.
  do {
    const jobs = [];
    for (let i = 0; i < regions.length; i += 2) {
      const contours = regions[i].concat(regions[i + 1] ?? []);
      if (!fitsOffsetJob(contours)) throw new PaintOperationError("budget-exceeded", "Too many curves to unite");
      jobs.push({
        key: i,
        operation: "offsetCompoundPath",
        path: { contours, fillRule: "nonzero" },
        amount: 0,
        options: { fit: "simple", tolerance: 0.1 },
      });
    }
    const entries = await service.requestCommit(jobs, remaining());
    regions = completedPaths(entries, jobs);
    if (regions.some((paths) => !paths.length))
      throw new PaintOperationError("paint-incomplete", "Union returned an empty region");
  } while (regions.length > 1);
  return { path: { contours: regions[0], fillRule: "nonzero" }, color };
}
