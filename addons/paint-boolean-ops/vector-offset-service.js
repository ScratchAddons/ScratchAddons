import { makeStrokeMatcher, matchesPaint } from "./stroke-match.js";
import {
  LatestOffsetWorker,
  browserWorkerUrl,
  dataToPaperItem,
  paperPathToData,
} from "../../libraries/thirdparty/cs/paper-vector-offset-client.min.js";

export const MAX_VECTOR_OFFSET_BATCH_JOBS = 256;

// Offset uses the stored corner style even if the outline itself is invisible.
export const cornerOptions = (item) => {
  const join = item?.strokeJoin?.toString().toLowerCase();
  if (join !== "miter") return { join: join === "bevel" ? "bevel" : "round" };
  const limit = Number(item.miterLimit);
  return { join, miterLimit: Number.isFinite(limit) && limit >= 1 ? limit : 10 };
};

const PREVIEW_DEADLINE_MS = 50;
const COMMIT_DEADLINE_MS = 500;

export const indexVectorOffsetResults = (results) => new Map(results.map((entry) => [entry.key, entry]));

/** An empty contour list is a valid collapse. A missing or failed leaf invalidates the whole frame. */
export const completeOffsetFrame = (jobs, results) => {
  const frame = indexVectorOffsetResults(results);
  const failed = jobs.filter(({ key }) => frame.get(key)?.result?.status !== "complete");
  if (!failed.length) return frame;
  console.warn(
    "[paint-boolean-ops] Keeping the displayed shape after an incomplete offset",
    failed.map(({ key }) => ({
      key,
      reason: frame.get(key)?.error ?? frame.get(key)?.result?.status ?? "missing-result",
    }))
  );
  return null;
};

// Each contour has its own transform. A detached Paper.Shape conversion also needs its former parent.
function readGeometry(paper, item, detachedParent) {
  function readPath(path) {
    return paperPathToData(path, {
      mapPoint: ({ x, y }) => {
        const point = path.localToGlobal(new paper.Point(x, y));
        return detachedParent ? detachedParent.localToGlobal(point) : point;
      },
    });
  }
  if (item instanceof paper.CompoundPath) {
    return { contours: item.children.map(readPath), fillRule: item.fillRule === "evenodd" ? "evenodd" : "nonzero" };
  }
  return readPath(item);
}

// Paper paints a straight closing edge on an open fill. Make that edge explicit in the Worker copy.
const closeFillContour = (path) => {
  if (path.closed || !path.curves.length) return;
  const first = path.curves[0].p0;
  const lastCurve = path.curves.at(-1);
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

export function createFillJob(paper, key, item, options, detachedParent = null) {
  const path = readGeometry(paper, item, detachedParent);
  for (const contour of path.contours ?? [path]) closeFillContour(contour);
  return { key, operation: path.contours ? "offsetCompoundPath" : "offsetPath", path, amount: 0, options };
}

export function createStrokeJob(paper, key, item, width, options, detachedParent = null) {
  const path = readGeometry(paper, item, detachedParent);
  return { key, operation: "expandStroke", path, amount: width, options };
}

// The Worker returns project coordinates unless Outline Stroke captured a scaling stroke in local space.
export function operationPathsToPaperItem(paper, paths, coordinateSpace, style) {
  return dataToPaperItem(paper, paths, {
    insert: false,
    mapPoint: coordinateSpace ? ({ x, y }) => coordinateSpace.globalToLocal(new paper.Point(x, y)) : undefined,
    style,
  });
}

export class VectorOffsetService {
  // The userscript runs in the page. A Blob URL gives its Worker the same origin.
  static async create(paper) {
    const response = await fetch(browserWorkerUrl);
    if (!response.ok) {
      throw new Error(`Could not load Paper Vector Offset Worker (${response.status}).`);
    }
    const workerSource = await response.text();
    const workerBlobUrl = URL.createObjectURL(new Blob([workerSource], { type: "text/javascript" }));
    return new VectorOffsetService(paper, workerBlobUrl);
  }

  constructor(paper, workerBlobUrl) {
    const workerFactory = () => new Worker(workerBlobUrl);
    this.paper = paper;
    this.workerBlobUrl = workerBlobUrl;
    this.previewWorker = new LatestOffsetWorker({
      workerFactory,
      defaultDeadlineMs: PREVIEW_DEADLINE_MS,
      hardTimeoutGraceMs: 50,
    });
    this.commitWorker = new LatestOffsetWorker({
      workerFactory,
      defaultDeadlineMs: COMMIT_DEADLINE_MS,
      hardTimeoutGraceMs: 100,
    });
    this.disposed = false;
  }

  requestPreview(jobs, deadlineMs = PREVIEW_DEADLINE_MS) {
    return this.previewWorker.requestBatch(jobs, { deadlineMs });
  }

  cancelPreview() {
    this.previewWorker.cancel();
  }

  // Moving the slider may cancel previews while an outline operation is still running.
  requestCommit(jobs, deadlineMs = COMMIT_DEADLINE_MS) {
    return this.commitWorker.requestBatch(jobs, { deadlineMs });
  }

  tracePaint(mask, deadlineMs) {
    return this.commitWorker.request("tracePaint", mask, 0, { deadlineMs });
  }

  /** Closed contours use geometric paint even when Canvas draws a false inner rim.
   * For open strokes, compare with the host renderer at a bounded capture scale. */
  async requestStrokeCommit(jobs, budgetMs = COMMIT_DEADLINE_MS) {
    const end = performance.now() + budgetMs;
    const entries = await this.requestCommit(jobs, budgetMs);
    for (const [i, entry] of entries.entries()) {
      const { path, amount, options } = jobs[i];
      if (entry.result?.status !== "complete" || (path.contours ?? [path]).some((p) => p.closed)) continue;
      if (performance.now() >= end) {
        entry.result = { status: "budget-exceeded", paths: [] };
        continue;
      }
      let matcher;
      try {
        matcher = makeStrokeMatcher(path, this.paper);
        const { output, ...sample } = matcher.capture(entry.result.paths, amount, options);
        if (matchesPaint(sample.alpha, output, sample.width, sample.height)) continue;
        // Return control to the editor's Paper scope while the Worker traces the captured stroke.
        this.paper.activate();
        const deadlineMs = Math.min(350, end - performance.now());
        if (deadlineMs <= 0) {
          entry.result = { status: "budget-exceeded", paths: [] };
          continue;
        }
        const traced = await this.tracePaint(sample, deadlineMs);
        if (traced.status !== "complete") {
          entry.result = traced;
          continue;
        }
        const check = matcher.capture(traced.paths, amount, options, sample);
        entry.result = matchesPaint(check.alpha, check.output, check.width, check.height)
          ? traced
          : { status: "paint-incomplete", paths: [] };
      } finally {
        matcher?.dispose();
        this.paper.activate();
      }
    }
    return entries;
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.previewWorker.dispose();
    this.commitWorker.dispose();
    URL.revokeObjectURL(this.workerBlobUrl);
  }
}
