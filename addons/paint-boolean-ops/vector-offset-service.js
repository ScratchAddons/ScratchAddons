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

const toPaperPoint = (paper, value) => new paper.Point(value.x, value.y);

// A detached shape still maps into its original parent's local coordinates.
const createToProjectMapper =
  (item, paper, detachedParent = null) =>
  (value) => {
    let point = item.localToGlobal(toPaperPoint(paper, value));
    if (detachedParent) point = detachedParent.localToGlobal(point);
    return { x: point.x, y: point.y };
  };

const createFromProjectMapper = (coordinateSpace, paper) => (value) => {
  if (!coordinateSpace) return { x: value.x, y: value.y };
  const point = coordinateSpace.globalToLocal(toPaperPoint(paper, value));
  return { x: point.x, y: point.y };
};

// Transform each compound child separately. Its matrix can differ from the parent's.
const paperItemToOperationData = (item, paper, { detachedParent = null } = {}) => {
  if (item instanceof paper.Path) {
    return paperPathToData(item, {
      mapPoint: createToProjectMapper(item, paper, detachedParent),
    });
  }
  if (item instanceof paper.CompoundPath) {
    return {
      contours: item.children.map((child) =>
        paperPathToData(child, {
          mapPoint: createToProjectMapper(child, paper, detachedParent),
        })
      ),
      fillRule: item.fillRule === "evenodd" ? "evenodd" : "nonzero",
    };
  }
  throw new TypeError("Expected a Paper Path or CompoundPath.");
};

// Rebuild detached geometry in the coordinate space where the caller will insert it.
export const operationPathsToPaperItem = (paper, paths, coordinateSpace, style) => {
  return dataToPaperItem(paper, paths, {
    insert: false,
    mapPoint: createFromProjectMapper(coordinateSpace, paper),
    style,
  });
};

// The amount is a full width for a stroke and a signed distance for a fill.
export const createPaperGeometryJob = (paper, key, item, kind, amount, options = {}, conversionOptions = {}) => {
  const path = paperItemToOperationData(item, paper, conversionOptions);
  if (kind === "stroke") {
    return { key, operation: "expandStroke", path, amount, options };
  }
  if (item instanceof paper.CompoundPath) {
    return { key, operation: "offsetCompoundPath", path, amount, options };
  }
  if (item.closed) {
    return { key, operation: "offsetPath", path, amount, options };
  }
  return { key, operation: "offsetContour", path, amount, options };
};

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
