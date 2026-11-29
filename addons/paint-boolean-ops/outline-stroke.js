import TextToPath from "./text-to-path.js";
import { getVisiblePaintTargets } from "./paper-helpers.js";
import {
  cornerOptions,
  createStrokeJob,
  indexVectorOffsetResults,
  MAX_VECTOR_OFFSET_BATCH_JOBS,
  operationPathsToPaperItem,
} from "./vector-offset-service.js";

// Share the geometry budget across leaves and reserve the remaining time for the paint comparison.
const OUTLINE_GEOMETRY_MS = 450;
const OUTLINE_BUDGET_MS = 500;

function* strokedLeaves(items, paper) {
  for (const item of items) {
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
  try {
    const source = item.clone(false);
    source.matrix = item.strokeScaling ? new paper.Matrix() : item.globalMatrix;
    let path = source;
    if (source instanceof paper.Shape) path = source.toPath(false);
    else if (source instanceof paper.PointText) path = TextToPath.convert(source, paper);
    if (!(path instanceof paper.Path || path instanceof paper.CompoundPath)) return null;
    const template = createStrokeJob(paper, key, path, item.strokeWidth, {
      ...cornerOptions(item),
      cap: resolveStrokeCap(item),
      tolerance: 0.1,
      fit: "simple",
    });
    return {
      item,
      strokeColor: item.strokeColor.clone(),
      template,
    };
  } catch (error) {
    console.error("[paint-boolean-ops] Could not capture a stroke leaf", error);
    return null;
  }
};

export function initOutlineStroke({
  addon,
  msg,
  getService,
  getPaintEditorStateNode,
  commitPaintEdit,
  deferUpdateButtonStates,
}) {
  const performOutlineStroke = async () => {
    const paper = await addon.tab.traps.getPaper();
    const targets = getVisiblePaintTargets(paper);
    if (!targets.length) return;

    let service;
    try {
      service = await getService(paper);
      if (addon.self.disabled) return;
    } catch (error) {
      console.error("[paint-boolean-ops] Vector offset Worker unavailable", error);
      return;
    }

    const editor = getPaintEditorStateNode();
    if (!editor) return;
    const imageId = editor.props.imageId;
    const captures = [];
    let count = 0;
    for (const item of strokedLeaves(targets, paper)) {
      if (count === MAX_VECTOR_OFFSET_BATCH_JOBS) {
        console.warn(
          `[paint-boolean-ops] Outline Stroke is bounded to ${MAX_VECTOR_OFFSET_BATCH_JOBS} leaves per action.`
        );
        break;
      }
      const capture = captureStrokeExpansion(item, paper, `stroke-leaf-${count++}`);
      if (capture) captures.push(capture);
    }
    if (!captures.length) return;

    const deadlineMs = OUTLINE_GEOMETRY_MS / captures.length;
    const jobs = captures.map((capture) => ({
      ...capture.template,
      options: { ...capture.template.options, deadlineMs },
    }));
    let results;
    try {
      results = await service.requestStrokeCommit(jobs, OUTLINE_BUDGET_MS);
    } catch (error) {
      console.error("[paint-boolean-ops] Outline-to-Shape Worker request failed", error);
      return;
    }

    const resultMap = indexVectorOffsetResults(results);
    const failed = results.filter((entry) => entry.result?.status !== "complete");
    if (failed.length) console.warn("[paint-boolean-ops] Outline Stroke kept the original for failed paths", failed);
    if (
      addon.self.disabled ||
      editor !== getPaintEditorStateNode() ||
      editor.props.imageId !== imageId ||
      captures.some(({ item }) => !item.isInserted() || item.project !== paper.project)
    )
      return;
    let changed = false;
    for (const capture of captures) {
      const entry = resultMap.get(capture.template.key);
      if (entry?.result?.status !== "complete" || !entry.result.paths.length) continue;
      const projectToLocal = capture.item.strokeScaling ? null : capture.item;
      const outline = operationPathsToPaperItem(paper, entry.result.paths, projectToLocal);
      outline.copyAttributes(capture.item);
      outline.fillColor = capture.strokeColor;
      outline.strokeColor = null;
      outline.strokeWidth = 0;
      const wasSelected = capture.item.selected;
      capture.item.selected = false;
      outline.selected = wasSelected;
      outline.insertAbove(capture.item);
      // A filled shape keeps its original fill beneath the newly editable outline.
      if (capture.item.fillColor) {
        capture.item.strokeColor = null;
        capture.item.strokeWidth = 0;
      } else {
        capture.item.remove();
      }
      changed = true;
    }

    if (changed) commitPaintEdit();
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
      void performOutlineStroke();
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
