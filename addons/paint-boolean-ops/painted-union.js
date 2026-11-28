import { createFillJob, createStrokeJob, indexVectorOffsetResults } from "./vector-offset-service.js";

// Place one result behind the backmost selected branch of the common parent.
export function insertionAnchor(roots) {
  let parent = roots[0].parent;
  while (parent && !roots.every((item) => item.isDescendant(parent))) parent = parent.parent;
  if (!parent) throw Error("unsupported-paint");
  const branches = roots.map((item) => {
    while (item.parent !== parent) item = item.parent;
    return item;
  });
  return branches.reduce((bottom, item) => (item.index < bottom.index ? item : bottom));
}

// A single project-space stroke width can represent rotation and uniform scale, including a reflection.
function strokeScale(item) {
  const m = item.globalMatrix;
  if (!item.strokeScaling) throw Error("unsupported-paint");
  const x = Math.hypot(m.a, m.b);
  const y = Math.hypot(m.c, m.d);
  if (!x || Math.abs(x - y) > 1e-7 * x || Math.abs(m.a * m.c + m.b * m.d) > 1e-7 * x * y) {
    throw Error("unsupported-paint");
  }
  return x;
}

function isPainted(color) {
  if (!color || color.alpha === 0) return false;
  if (color.gradient && color.gradient.stops.some((stop) => stop.color.alpha === 0)) throw Error("unsupported-paint");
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
  // Bound both the main-thread pixel read and the Worker trace. A clear rim
  // around the letters lets the tracer close every boundary, including holes.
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
    if (width < 2 || height < 2) throw Error("empty-paint");
    const alpha = sample.getContext("2d").getImageData(0, 0, width, height).data;
    const result = await service.tracePaint({ alpha, width, height, origin, scale: scale / divisor }, remaining());
    if (result.status === "complete") {
      if (!result.paths.length) throw Error("empty-paint");
      if (fitsOffsetJob(result.paths)) return result.paths;
    } else if (result.status !== "budget-exceeded") throw Error(result.status);
  }
  throw Error("budget-exceeded");
}

/** Normalize each fill with its own fill rule, expand strokes, then union their
 * consistently oriented regions. All topology and curve fitting run in the Worker. */
export async function paintedUnion(paper, roots, service, { forSticker = false, budgetMs = 500 } = {}) {
  const end = performance.now() + budgetMs;
  function remaining() {
    const ms = end - performance.now();
    if (ms <= 0) throw Error("budget-exceeded");
    return ms;
  }
  const fills = [],
    strokes = [],
    lettering = [];
  let count = 0,
    color = null,
    curves = 0;
  function collect(item) {
    if (++count > 256) throw Error("budget-exceeded");
    remaining();
    if (!item.visible || !item.opacity) {
      if (!forSticker) throw Error("unsupported-paint");
      return;
    }
    if (item.clipped || item.clipMask || item.blendMode !== "normal") throw Error("unsupported-paint");
    if (item instanceof paper.Group) {
      for (const child of item.children) collect(child);
      return;
    }
    const text = item instanceof paper.PointText;
    const shape = item instanceof paper.Shape;
    if (!(shape || item instanceof paper.Path || item instanceof paper.CompoundPath || (forSticker && text))) {
      throw Error("unsupported-paint");
    }
    const hasFill = isPainted(item.fillColor);
    const hasStroke = item.strokeWidth > 0 && isPainted(item.strokeColor);
    if (text && !item.content.trim()) return;
    if (hasStroke && item.dashArray?.length) throw Error("unsupported-paint");
    if (!color && (hasFill || hasStroke)) color = (hasFill ? item.fillColor : item.strokeColor).clone();

    if (text) {
      if (hasFill || hasStroke) lettering.push({ key: count, item, hasFill, hasStroke });
      return;
    }
    const path = shape ? item.toPath(false) : item;
    for (const part of path instanceof paper.CompoundPath ? path.children : [path]) {
      curves += part.segments.length;
      if (curves > 2048) throw Error("budget-exceeded");
    }
    if (!hasFill && !hasStroke && !forSticker) throw Error("unsupported-paint");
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
  const byLeaf = new Map();
  function completedPaths(entries, jobs) {
    const map = indexVectorOffsetResults(entries);
    return jobs.map((job) => {
      const result = map.get(job.key)?.result;
      if (result?.status !== "complete") throw Error(result?.status ?? "paint-incomplete");
      return result.paths;
    });
  }
  function accept(entries, jobs) {
    completedPaths(entries, jobs).forEach((paths, i) => {
      const key = jobs[i].key;
      byLeaf.set(key, [...(byLeaf.get(key) ?? []), ...paths]);
    });
  }
  for (const text of lettering) {
    const contours = await traceTextContours(text.item, text, service, remaining);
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
  if (!regions.length) throw Error("empty-paint");
  // Union pairs first so overlapping details disappear before a larger group hits the curve limit.
  do {
    const jobs = [];
    for (let i = 0; i < regions.length; i += 2) {
      const contours = regions[i].concat(regions[i + 1] ?? []);
      if (!fitsOffsetJob(contours)) throw Error("budget-exceeded");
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
    if (regions.some((paths) => !paths.length)) throw Error("paint-incomplete");
  } while (regions.length > 1);
  return { path: { contours: regions[0], fillRule: "nonzero" }, color };
}
