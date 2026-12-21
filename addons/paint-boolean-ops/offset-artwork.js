import { dataToPaperItem } from "../../libraries/thirdparty/cs/paper-vector-offset-client.min.js";
import { insertionAnchor } from "./painted-union.js";
import { PaintOperationError } from "./paint-errors.js";
import {
  cornerOptions,
  createFillJob,
  MAX_VECTOR_OFFSET_BATCH_JOBS,
  operationPathsToPaperItem,
} from "./vector-offset-service.js";

const PREVIEW_TOLERANCE = 0.25;

export const referenceRadius = (item) => {
  const radius = Math.min(item.bounds.width, item.bounds.height) / 2;
  return Number.isFinite(radius) && radius > 0 ? radius : null;
};

// SVG can give a straight open path a default fill even though it encloses no area.
const isOpenLine = (path) => {
  if (path.closed) return false;
  const curves = path.curves.filter((curve) => !curve.point1.equals(curve.point2) || curve.hasHandles());
  return curves.every((curve) => curve.isCollinear(curves[0]));
};

// Capture the hierarchy once. Each leaf keeps the Worker template reused while dragging.
const captureTree = (item, paper, capture) => {
  // Ordinary Offset keeps the clipping hierarchy and edits its contents;
  // the mask itself is never offset.
  if (!item.visible || item.guide || item.clipMask) return { type: "preserve", source: item };
  if (item instanceof paper.Group) {
    return {
      type: "group",
      source: item,
      children: item.children.map((child) => captureTree(child, paper, capture)),
    };
  }

  const radius = referenceRadius(item);
  if (!radius) return { type: "preserve", source: item };
  const text = item instanceof paper.PointText;
  const shape = item instanceof paper.Shape;
  const path = shape ? item.toPath(false) : item;
  if (text) {
    if (!item.content.trim() || (!item.hasFill() && !item.hasStroke())) return { type: "preserve", source: item };
  } else {
    if (!(path instanceof paper.Path || path instanceof paper.CompoundPath)) return { type: "preserve", source: item };
    const contours = path instanceof paper.CompoundPath ? path.children : [path];
    // Open stroke-only paths have no enclosed area to offset. Preserve them
    // for Outline Stroke, which can convert their painted width to a filled shape.
    if ((!item.hasFill() && contours.some((contour) => !contour.closed)) || contours.every(isOpenLine)) {
      return { type: "preserve", source: item };
    }
  }
  if (capture.next >= MAX_VECTOR_OFFSET_BATCH_JOBS)
    throw new PaintOperationError("budget-exceeded", "Too many paths to offset in one operation");
  if (!item.globalMatrix.isInvertible())
    throw new PaintOperationError("unsupported-paint", "Artwork has a non-invertible transform");

  const key = `offset-leaf-${capture.next++}`;
  const options = { ...cornerOptions(item), fit: "simple", tolerance: PREVIEW_TOLERANCE };
  let template;
  if (text) {
    // Trace editable text on first use, once the panel can show a pending preview.
    template = { key, operation: "offsetCompoundPath", options };
  } else {
    template = createFillJob(paper, key, path, options, shape ? item.parent : null);
  }
  const leaf = { type: "offset", source: item, radius, template };
  capture.leaves.push(leaf);
  if (text) capture.text.push(leaf);
  return leaf;
};

export function captureOffsetArtwork(paper, selected, region, color) {
  const capture = { next: 0, leaves: [], text: [] };
  let records;
  if (region) {
    const base = insertionAnchor(selected);
    const backing = {
      type: "offset",
      backing: true,
      fillColor: color,
      source: base,
      template: {
        key: "sticker",
        operation: "offsetCompoundPath",
        path: region.path,
        options: { join: "round", fit: "simple", tolerance: PREVIEW_TOLERANCE },
      },
    };
    capture.leaves.push(backing);
    records = [{ original: base, tree: backing, preview: null }];
  } else {
    records = [];
    // A selected root with no offsettable leaves can stay in place through preview and commit.
    for (const original of selected) {
      const leafCount = capture.leaves.length;
      const tree = captureTree(original, paper, capture);
      if (capture.leaves.length > leafCount) records.push({ original, tree, preview: null });
    }
  }
  return {
    records,
    leaves: capture.leaves,
    text: capture.text,
    guideLeaves: capture.leaves.filter((leaf) => leaf.source.visible),
  };
}

// Rebuild in the original local coordinates so groups, matrices and styles survive the edit.
export const rebuildTree = (tree, resultMap, paper) => {
  if (tree.type === "preserve") return tree.source.clone({ insert: false });
  if (tree.type === "group") {
    const group = new paper.Group({ insert: false });
    group.copyAttributes(tree.source);
    for (const childTree of tree.children) {
      const child = rebuildTree(childTree, resultMap, paper);
      if (child) group.addChild(child);
    }
    return group.children.length ? group : null;
  }

  const entry = resultMap.get(tree.template.key);
  if (!entry.result.paths.length) return null;
  if (tree.backing) {
    return operationPathsToPaperItem(paper, entry.result.paths, tree.source.parent, {
      fillColor: tree.fillColor,
      strokeWidth: 0,
    });
  }
  const output = operationPathsToPaperItem(paper, entry.result.paths, tree.source);
  output.copyAttributes(tree.source);
  output.selected = false;
  output.visible = true;
  return output;
};

// Scratch excludes its guide layer from costume SVGs and Undo snapshots. The
// source contours are fixed throughout the drag, including when the offset collapses.
export function showOffsetOrigin({ paper, originGuide, guideLeaves }) {
  if (!originGuide.parent && guideLeaves.length) {
    const layer = paper.project.layers.find((item) => item.data.isGuideLayer);
    if (!layer) return;
    // A previous attempt may have failed while creating detached guide paths.
    originGuide.removeChildren();
    // A dark dashed line with a wider white halo stays visible over both
    // light and dark artwork. Non-scaling strokes keep a fixed screen width.
    for (const leaf of guideLeaves) {
      const path = leaf.template.path;
      const outline = dataToPaperItem(paper, path.contours ?? [path], {
        style: {
          fillColor: null,
          strokeColor: "#37465a",
          strokeWidth: 1.4,
          strokeScaling: false,
          strokeCap: "butt",
          dashArray: [4, 4],
        },
      });
      const halo = outline.clone({ insert: false });
      halo.strokeColor = "white";
      halo.strokeWidth = 2.6;
      originGuide.addChild(new paper.Group({ insert: false, children: [halo, outline] }));
    }
    layer.addChild(originGuide);
  }
  originGuide.visible = true;
}
