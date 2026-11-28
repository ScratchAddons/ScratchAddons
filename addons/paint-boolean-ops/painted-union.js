import { createPaperGeometryJob } from "./vector-offset-service.js";

/**
 * Close captured Paper fill geometry with an explicit cubic. Worker path
 * data requires the final curve endpoint to meet the first curve start;
 * Paper itself can render an open path as though that closing edge exists.
 */
export const closeCapturedPathData = (path) => {
  if (path.closed || !path.curves.length) return;
  const first = path.curves[0].p0;
  const lastCurve = path.curves[path.curves.length - 1];
  const last = lastCurve.p3;
  const dx = first.x - last.x;
  const dy = first.y - last.y;
  if (Math.hypot(dx, dy) <= 0.01) {
    lastCurve.p3 = { x: first.x, y: first.y };
  } else {
    path.curves.push({
      p0: { x: last.x, y: last.y },
      p1: { x: last.x + dx / 3, y: last.y + dy / 3 },
      p2: { x: last.x + (2 * dx) / 3, y: last.y + (2 * dy) / 3 },
      p3: { x: first.x, y: first.y },
    });
  }
  path.closed = true;
};

// Place one result behind the backmost selected branch of the common parent.
export function insertionAnchor(roots) {
  let parent = roots[0].parent;
  while (parent && !roots.every(item => item.isDescendant(parent))) parent = parent.parent;
  if (!parent) throw Error("unsupported-paint");
  const branches = roots.map(item => {
    while (item.parent !== parent) item = item.parent;
    return item;
  });
  return branches.reduce((bottom, item) => item.index < bottom.index ? item : bottom);
}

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
  if (color.gradient && color.gradient.stops.some(stop => stop.color.alpha === 0)) throw Error("unsupported-paint");
  return true;
}

/** Normalize each fill with its own fill rule, expand strokes, then union their
 * consistently oriented regions. All topology and curve fitting run in the Worker. */
export async function paintedUnion(paper, roots, service, replacing) {
  const end = performance.now() + 500;
  function remaining() {
    const ms = end - performance.now();
    if (ms <= 0) throw Error("budget-exceeded");
    return ms;
  }
  const fills = [], strokes = [];
  let count = 0, color = null, curves = 0;
  function collect(item) {
    if (++count > 256) throw Error("budget-exceeded");
    remaining();
    if (!item.visible || !item.opacity) {
      if (replacing) throw Error("unsupported-paint");
      return;
    }
    if (item.clipped || item.clipMask || item.blendMode !== "normal") throw Error("unsupported-paint");
    if (item instanceof paper.Group) {
      for (const child of item.children) collect(child);
      return;
    }
    const shape = item instanceof paper.Shape;
    const path = shape ? item.toPath(false) : item;
    if (!(path instanceof paper.Path || path instanceof paper.CompoundPath)) throw Error("unsupported-paint");
    try {
      const parts = path instanceof paper.CompoundPath ? path.children : [path];
      for (const part of parts) {
        curves += part.segments.length;
        if (curves > 2048) throw Error("budget-exceeded");
      }
      const hasFill = isPainted(item.fillColor);
      const hasStroke = item.strokeWidth > 0 && isPainted(item.strokeColor);
      if (!hasFill && !hasStroke && replacing) throw Error("unsupported-paint");
      if (!color && (hasFill || hasStroke)) color = (hasFill ? item.fillColor : item.strokeColor).clone();
      const options = { fit: "simple", tolerance: 0.1 };
      const space = shape ? { detachedParent: item.parent } : {};
      if (hasFill) {
        const job = createPaperGeometryJob(paper, count, path, "offset", 0, options, space);
        for (const c of job.path.contours ?? [job.path]) closeCapturedPathData(c);
        job.operation = job.path.contours ? "offsetCompoundPath" : "offsetPath";
        fills.push(job);
      }
      if (hasStroke) {
        if (item.dashArray?.length) throw Error("unsupported-paint");
        strokes.push(createPaperGeometryJob(paper, count, path, "stroke", item.strokeWidth * strokeScale(item),
          { ...options, join: item.strokeJoin, cap: item.strokeCap, miterLimit: item.miterLimit }, space));
      }
    } finally {
      if (shape) path.remove();
    }
  }
  for (const root of roots) collect(root);
  const byLeaf = new Map();
  function completedPaths(entries, jobs) {
    const map = new Map(entries.map(entry => [entry.key, entry.result]));
    return jobs.map(job => {
      const result = map.get(job.key);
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
  if (fills.length) accept(await service.requestCommit(fills, remaining()), fills);
  if (strokes.length) accept(await service.requestStrokeCommit(strokes, remaining()), strokes);
  let regions = [...byLeaf.values()].filter(paths => paths.length);
  if (!regions.length) throw Error("empty-paint");
  // Merge nearby pieces before gathering the entire selection. Overlapping
  // face details then disappear before they exhaust a single job's vertex limit.
  do {
    const jobs = [];
    for (let i = 0; i < regions.length; i += 2) {
      const contours = regions[i].concat(regions[i + 1] ?? []);
      if (contours.length > 32 || contours.reduce((n, p) => n + p.curves.length, 0) > 256) throw Error("budget-exceeded");
      jobs.push({ key: i, operation: "offsetCompoundPath", path: { contours, fillRule: "nonzero" },
        amount: 0, options: { fit: "simple", tolerance: 0.1 } });
    }
    const entries = await service.requestCommit(jobs, remaining());
    regions = completedPaths(entries, jobs);
    if (regions.some(paths => !paths.length)) throw Error("paint-incomplete");
  } while (regions.length > 1);
  return { path: { contours: regions[0], fillRule: "nonzero" }, color };
}
