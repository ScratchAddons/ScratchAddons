import TextToPath from "./text-to-path.js";
import { getTopLevelSelected, getVisiblePaintTargets } from "./paper-helpers.js";
import { PaintOperationError } from "./paint-errors.js";
import {
  cornerOptions,
  createStrokeJob,
  failedVectorOffsetJobs,
  indexVectorOffsetResults,
  MAX_VECTOR_OFFSET_BATCH_JOBS,
  operationPathsToPaperItem,
} from "./vector-offset-service.js";

// Share the geometry budget across leaves and reserve the remaining time for the paint comparison.
const OUTLINE_GEOMETRY_MS = 450;
const OUTLINE_BUDGET_MS = 500;

function* strokedLeaves(items, paper) {
  for (const item of items) {
    // The mask controls visibility even if Paper stores a stroke style on it.
    // Other leaves can be expanded in place without losing the clipping group.
    if (item.clipMask || item.guide) continue;
    if (item instanceof paper.Group) yield* strokedLeaves(item.children, paper);
    else if (item.strokeWidth > 0 && item.strokeColor && !item.dashArray?.length) yield item;
  }
}

const resolveStrokeCap = (item) => {
  const cap = item?.strokeCap?.toString().toLowerCase();
  return cap === "round" || cap === "square" ? cap : "butt";
};

// Expand a scaling stroke in its own coordinates. The filled result inherits the same transform.
const captureStrokeExpansion = (item, paper, key) => {
  if (!item.strokeScaling && !item.globalMatrix.isInvertible())
    throw new PaintOperationError("unsupported-paint", "Artwork has a non-invertible transform");
  const source = item.clone(false);
  source.matrix = item.strokeScaling ? new paper.Matrix() : item.globalMatrix;
  let path = source;
  if (source instanceof paper.Shape) path = source.toPath(false);
  else if (source instanceof paper.PointText) path = TextToPath.convert(source, paper);
  if (!path) return null;
  if (!(path instanceof paper.Path || path instanceof paper.CompoundPath))
    throw new PaintOperationError("unsupported-paint", `Cannot expand the stroke of ${item.className}`);
  const template = createStrokeJob(paper, key, path, item.strokeWidth, {
    ...cornerOptions(item),
    cap: resolveStrokeCap(item),
    tolerance: 0.1,
    fit: "simple",
  });
  return { item, strokeColor: item.strokeColor.clone(), template };
};

export function initOutlineStroke({
  addon,
  msg,
  getService,
  getPaintEditorStateNode,
  commitPaintEdit,
  deferUpdateButtonStates,
  watchSelection,
  reportPaintFailure,
}) {
  const performOutlineStroke = async (rect) => {
    let current = () => !addon.self.disabled;
    let applying = false;
    try {
      const paper = await addon.tab.traps.getPaper();
      if (!current()) return;
      const targets = getVisiblePaintTargets(getTopLevelSelected(paper));
      const editor = getPaintEditorStateNode();
      if (!editor || !targets.length) return;
      current = watchSelection(editor, paper, targets);
      const captures = [];
      let count = 0;
      for (const item of strokedLeaves(targets, paper)) {
        if (count === MAX_VECTOR_OFFSET_BATCH_JOBS)
          throw new PaintOperationError("budget-exceeded", "Too many strokes to expand in one operation");
        const capture = captureStrokeExpansion(item, paper, `stroke-leaf-${count++}`);
        if (capture) captures.push(capture);
      }
      if (!captures.length) return;

      const deadlineMs = OUTLINE_GEOMETRY_MS / captures.length;
      const jobs = captures.map(({ template }) => ({
        ...template,
        options: { ...template.options, deadlineMs },
      }));
      const service = await getService(paper);
      if (!current()) return;
      const resultMap = indexVectorOffsetResults(await service.requestStrokeCommit(jobs, OUTLINE_BUDGET_MS));
      if (!current() || captures.some(({ item }) => !item.isInserted() || item.project !== paper.project)) return;
      applying = true;

      // A failed Worker result affects only that stroke. Build all successful
      // replacements before modifying originals so an exception cannot leave
      // half of a stroke underneath its new filled outline.
      const failed = failedVectorOffsetJobs(jobs, resultMap);
      const outlines = [];
      for (const { item, strokeColor, template } of captures) {
        const entry = resultMap.get(template.key);
        if (entry?.result?.status !== "complete" || !entry.result.paths.length) continue;
        const outline = operationPathsToPaperItem(paper, entry.result.paths, item.strokeScaling ? null : item);
        outline.copyAttributes(item);
        outline.fillColor = strokeColor;
        outline.strokeColor = null;
        outline.strokeWidth = 0;
        outline.selected = false;
        outlines.push({ item, outline });
      }
      try {
        for (const { item, outline } of outlines)
          if (!outline.insertAbove(item)) throw new Error("Could not insert the expanded stroke");
      } catch (error) {
        for (const { outline } of outlines) outline.remove();
        throw error;
      }
      for (const { item, outline } of outlines) {
        const wasSelected = item.selected;
        item.selected = false;
        outline.selected = wasSelected;
        // A filled shape keeps its original fill beneath the editable outline.
        if (item.fillColor) {
          item.strokeColor = null;
          item.strokeWidth = 0;
        } else item.remove();
      }
      if (failed.length)
        reportPaintFailure(
          new PaintOperationError(outlines.length ? "paint-partial" : "paint-incomplete", failed.join(", ")),
          rect
        );
      if (outlines.length) commitPaintEdit();
    } catch (error) {
      // Applying an outline changes the selection itself, so the stale
      // request check is only relevant before the synchronous apply phase.
      if (applying || current()) reportPaintFailure(error, rect);
    }
  };

  let outlineButton = null;
  const mountOutlineButton = (swatchRow) => {
    if (swatchRow.querySelector(".sa-pbo-outline-expand-btn")) return;

    const swatchGroups = swatchRow.querySelectorAll('div[class*="color-picker_swatches_"]');
    if (swatchGroups.length < 2) return;

    const sampleButton = swatchRow.querySelector('div[class*="color-picker_clickable_"]');
    const sampleIcon = swatchRow.querySelector('img[class*="color-picker_swatch-icon_"]');
    const sampleGroup = swatchGroups[0];
    if (!sampleButton || !sampleIcon) return;

    const slot = document.createElement("div");
    slot.className = sampleGroup.className;

    const button = document.createElement("div");
    button.className = `${sampleButton.className} sa-pbo-outline-expand-btn`;
    button.title = msg("outline-to-shape-desc");
    button.setAttribute("role", "button");
    button.setAttribute("aria-label", msg("outline-to-shape"));
    addon.tab.displayNoneWhileDisabled(button);

    const icon = document.createElement("img");
    icon.draggable = false;
    icon.className = sampleIcon.className;
    icon.src = `${addon.self.dir}/icons/outline-to-shape.svg`;

    button.appendChild(icon);
    slot.appendChild(button);
    sampleGroup.insertAdjacentElement("afterend", slot);
    outlineButton = button;

    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (addon.self.disabled) return;
      if (button.classList.contains("sa-pbo-outline-expand-disabled")) return;
      void performOutlineStroke(button.getBoundingClientRect());
    });

    // Reflect current selection state immediately after injecting the button.
    deferUpdateButtonStates();
  };

  const outlineDropdownLoop = async () => {
    while (true) {
      const swatchRow = await addon.tab.waitForElement('div[class*="color-picker_swatch-row_"]', {
        markAsSeen: true,
        reduxCondition: (state) =>
          state.scratchGui.editorTab.activeTabIndex === 1 &&
          !state.scratchGui.mode.isPlayerOnly &&
          !!state.scratchPaint?.modals?.strokeColor,
      });
      if (!addon.tab.redux.state?.scratchPaint?.modals?.strokeColor) continue;
      mountOutlineButton(swatchRow);
    }
  };

  outlineDropdownLoop();
  return function updateOutlineButton(targets, paper) {
    if (!outlineButton) return;
    const enabled = !strokedLeaves(targets, paper).next().done;
    outlineButton.classList.toggle("sa-pbo-outline-expand-disabled", !enabled);
    outlineButton.setAttribute("aria-disabled", String(!enabled));
  };
}
