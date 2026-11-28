import { makeStrokeMatcher, matchesPaint } from "./stroke-match.js";
import {
  LatestOffsetWorker,
  browserWorkerUrl,
  dataToPaperItem,
  paperPathToData,
} from "../../libraries/thirdparty/cs/paper-vector-offset-client.min.js";

const PREVIEW_DEADLINE_MS = 50;
const COMMIT_DEADLINE_MS = 500;

/** Index Worker replies by the caller's stable leaf keys. */
export const indexVectorOffsetResults = (results) => new Map(results.map((entry) => [entry.key, entry]));

/** An empty contour list is a valid collapse. A missing or failed leaf invalidates the whole frame. */
export const completeOffsetFrame = (jobs, results, phase) => {
  const frame = indexVectorOffsetResults(results);
  const failed = jobs.filter(({ key }) => frame.get(key)?.result?.status !== "complete");
  if (!failed.length) return frame;
  console.warn(
    `[paint-boolean-ops] Incomplete offset ${phase}; keeping the displayed shape`,
    failed.map(({ key }) => ({ key, reason: frame.get(key)?.error ?? frame.get(key)?.result?.status ?? "missing-result" }))
  );
  return null;
};

/**
 * Convert a plain point used by Paper Vector Offset into the injected scope.
 * Paper transformation methods expect a scope-owned Point, not `{x, y}`.
 *
 * @param {object} paper Injected Scratch Paper scope.
 * @param {{x: number, y: number}} value Detached point data.
 * @returns {object} Scope-owned Paper point.
 */
const toPaperPoint = (paper, value) => new paper.Point(value.x, value.y);

/**
 * Create an affine mapper from one Paper item's local coordinates into the
 * project coordinate system used for Worker geometry.
 *
 * @param {object} item Paper item that owns the source curves.
 * @param {object} paper Injected Scratch Paper scope.
 * @param {object|null} [detachedParent] Original parent of a converted,
 * detached item whose own matrix still maps into parent-local coordinates.
 * @returns {(value: {x: number, y: number}) => {x: number, y: number}}
 */
const createToProjectMapper = (item, paper, detachedParent = null) => (value) => {
  let point = item.localToGlobal(toPaperPoint(paper, value));
  if (detachedParent) point = detachedParent.localToGlobal(point);
  return { x: point.x, y: point.y };
};

/**
 * Create an affine mapper from project coordinates into an item's local
 * coordinate system. A missing coordinate space leaves project coordinates
 * intact.
 *
 * @param {object|null} coordinateSpace Paper item defining output coordinates.
 * @param {object} paper Injected Scratch Paper scope.
 * @returns {(value: {x: number, y: number}) => {x: number, y: number}}
 */
const createFromProjectMapper = (coordinateSpace, paper) => (value) => {
  if (!coordinateSpace) return { x: value.x, y: value.y };
  const point = coordinateSpace.globalToLocal(toPaperPoint(paper, value));
  return { x: point.x, y: point.y };
};

/**
 * Copy a Path or CompoundPath into detached project-coordinate cubic data.
 * Compound children are converted separately so child transforms cannot be
 * hidden by assumptions about their parent's matrix.
 *
 * @param {object} item Paper Path or CompoundPath.
 * @param {object} paper Injected Scratch Paper scope.
 * @param {{detachedParent?: object|null}} [options] Coordinate context for a
 * converted item that is no longer attached to its original parent.
 * @returns {object} Serializable PathData or CompoundPathData.
 */
export const paperItemToOperationData = (item, paper, { detachedParent = null } = {}) => {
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

/**
 * Reconstruct a successful numeric result as a detached Paper item in the
 * requested Paper item's coordinate system. Insertion, selection, hierarchy,
 * and undo remain the caller's responsibility.
 *
 * @param {object} paper Injected Scratch Paper scope.
 * @param {object} result Paper Vector Offset result.
 * @param {object|null} coordinateSpace Paper item defining output coordinates.
 * @param {object} [style] Optional Paper style copied by the caller.
 * @returns {object|null} Detached Path or CompoundPath.
 */
export const operationResultToPaperItem = (paper, result, coordinateSpace, style) => {
  if (result?.status !== "complete" && result?.status !== "preview-partial") return null;
  return dataToPaperItem(paper, result.paths, {
    insert: false,
    mapPoint: createFromProjectMapper(coordinateSpace, paper),
    style,
  });
};

/**
 * Build one correctly discriminated Worker job for a Paper leaf item.
 * Filled Path and CompoundPath operations use orientation-aware morphology;
 * stroke outlining uses the same `expandStroke` operation for either source.
 *
 * @param {object} paper Injected Scratch Paper scope.
 * @param {string|number} key Caller-owned stable correlation key.
 * @param {object} item Paper Path or CompoundPath.
 * @param {"offset"|"stroke"} kind Filled offset or centered stroke expansion.
 * @param {number} amount Signed offset distance or full stroke width.
 * @param {object} options Numeric operation options.
 * @param {{detachedParent?: object|null}} [conversionOptions] Coordinate
 * context for a converted item detached from its original scene parent.
 * @returns {object} Serializable GeometryWorkerJob.
 */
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

/**
 * Addon-owned lifecycle wrapper around the generic latest-value scheduler.
 * It contains no selection, hierarchy, style, or undo policy.
 */
export class VectorOffsetService {
  /**
   * Fetch the web-accessible static Worker and create a page-origin Blob URL.
   * Scratch Addons userscripts run in page context, where a direct extension
   * URL Worker can violate the same-origin Worker restriction.
   *
   * @param {object} paper Injected Scratch Paper scope.
   * @returns {Promise<VectorOffsetService>} Ready and smoke-tested service.
   */
  static async create(paper) {
    const response = await fetch(browserWorkerUrl);
    if (!response.ok) {
      throw new Error(`Could not load Paper Vector Offset Worker (${response.status}).`);
    }
    const workerSource = await response.text();
    const workerBlobUrl = URL.createObjectURL(
      new Blob([workerSource], { type: "text/javascript" })
    );
    const workerFactory = () => new Worker(workerBlobUrl);
    const service = new VectorOffsetService(paper, workerBlobUrl, workerFactory);
    try {
      await service.verifyWorker();
      return service;
    } catch (error) {
      service.dispose();
      throw error;
    }
  }

  constructor(paper, workerBlobUrl, workerFactory) {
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

  /** Execute a tiny real batch so CSP and Worker loading fail during setup. */
  async verifyWorker() {
    const [entry] = await this.previewWorker.requestBatch(
      [
        {
          key: "worker-smoke-test",
          operation: "expandStroke",
          path: {
            closed: false,
            curves: [
              {
                p0: { x: 0, y: 0 },
                p1: { x: 1, y: 0 },
                p2: { x: 2, y: 0 },
                p3: { x: 3, y: 0 },
              },
            ],
          },
          amount: 1,
          options: { cap: "butt", tolerance: 0.1 },
        },
      ],
      { deadlineMs: PREVIEW_DEADLINE_MS }
    );
    if (!entry || "error" in entry || entry.result.status !== "complete") {
      throw new Error(entry?.error?.message || "Paper Vector Offset Worker smoke test failed.");
    }
  }

  /** Submit one coalescible preview frame. */
  requestPreview(jobs, deadlineMs = PREVIEW_DEADLINE_MS) {
    return this.previewWorker.requestBatch(jobs, { deadlineMs });
  }

  cancelPreview() {
    this.previewWorker.cancel();
  }

  /** Submit committed work through a separate, non-preview Worker instance. */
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
      if (entry.result?.status !== "complete" || (path.contours ?? [path]).some(p => p.closed)) continue;
      if (performance.now() >= end) {
        entry.result = { status: "budget-exceeded", paths: [] };
        continue;
      }
      let matcher;
      try {
        matcher = makeStrokeMatcher(path, this.paper);
        const mask = matcher.capture(entry.result.paths, amount, options);
        if (matchesPaint(mask.alpha, mask.output, mask.width, mask.height)) continue;
        this.paper.activate();
        const { output, ...sample } = mask;
        const deadlineMs = Math.min(350, end - performance.now());
        if (deadlineMs <= 0) {
          entry.result = { status: "budget-exceeded", paths: [] };
          continue;
        }
        const traced = await this.tracePaint(sample, deadlineMs);
        if (traced.status !== "complete") { entry.result = traced; continue; }
        const check = matcher.capture(traced.paths, amount, options, sample);
        entry.result = matchesPaint(check.alpha, check.output, check.width, check.height)
          ? traced : {status: "paint-incomplete", paths: []};
      } finally {
        matcher?.dispose();
        this.paper.activate();
      }
    }
    return entries;
  }

  /** Terminate both schedulers and release the page-origin Worker source URL. */
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.previewWorker.dispose();
    this.commitWorker.dispose();
    URL.revokeObjectURL(this.workerBlobUrl);
  }
}
