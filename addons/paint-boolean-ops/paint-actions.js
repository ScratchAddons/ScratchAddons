import { createOffsetControls, PANEL_RENDER_MS } from "./offset-controls.js";
import { initOutlineStroke } from "./outline-stroke.js";
import { getTopLevelSelected, getVisiblePaintTargets } from "./paper-helpers.js";
import { paintedUnion, insertionAnchor } from "./painted-union.js";
import { operationPathsToPaperItem, VectorOffsetService } from "./vector-offset-service.js";
import { PaintOperationError } from "./paint-errors.js";
import { OffsetCancelledError } from "../../libraries/thirdparty/cs/paper-vector-offset-client.min.js";

// Both toolbar layouts use the same Worker, editor selection and Undo boundary.
export function createPaintActions({ addon, msg, deferUpdateButtonStates, getPaintEditorStateNode }) {
  // Cache the startup promise, including after it resolves. If two actions
  // arrive while the Worker script is downloading, they share one service.
  let servicePromise = null;
  function getService(paper) {
    if (!servicePromise) {
      const request = VectorOffsetService.create(paper);
      servicePromise = request;
      request.catch(() => {
        // A failed download can be retried. An older request must not clear
        // the new service if the addon was re-enabled in the meantime.
        if (servicePromise === request) servicePromise = null;
      });
    }
    return servicePromise;
  }

  // Sync selected-items Redux state from current paper selection so the
  // selection decoration UI redraws, without committing an undo snapshot.
  const syncSelectionDecoration = () => {
    const stateNode = getPaintEditorStateNode();
    stateNode?.props?.setSelectedItems?.(stateNode.props.format);
  };

  const commitPaintEdit = () => {
    const editor = getPaintEditorStateNode();
    if (!editor) return;
    editor.handleUpdateImage();
    syncSelectionDecoration();
    deferUpdateButtonStates();
  };

  let opening = 0;
  // Opening a silhouette can span several Worker replies. A new gesture or
  // Escape takes precedence even when the selection itself stays the same.
  document.addEventListener(
    "pointerdown",
    () => {
      opening++;
    },
    true
  );
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Escape") opening++;
    },
    true
  );
  const notice = document.createElement("div");
  notice.className = "sa-pbo-paint-notice";
  notice.setAttribute("role", "status");
  let noticeTimer;
  function reportPaintFailure(error, rect) {
    // The Worker uses OffsetCancelledError both for cancelled work and for
    // reaching its hard time limit. Stale requests are ignored by the caller.
    const expected = error instanceof PaintOperationError || error instanceof OffsetCancelledError;
    if (expected) console.warn("[paint-boolean-ops]", error.message);
    else console.error("[paint-boolean-ops]", error);
    let message = "paint-incomplete";
    if (expected && error.code === "unsupported-paint") message = "paint-unsupported";
    if (expected && error.code === "paint-partial") message = "paint-partial";
    notice.textContent = msg(message);
    notice.style.left = Math.max(8, Math.min(rect.left, window.innerWidth - 300)) + "px";
    notice.style.top = rect.bottom + 8 + "px";
    document.body.appendChild(notice);
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => notice.remove(), 4200);
  }

  // A preparation may outlive a costume switch, Undo or a new pointer gesture.
  function watchSelection(editor, paper, selected, token) {
    const imageId = editor.props.imageId;
    const undo = addon.tab.redux.state.scratchPaint.undo;
    return () => {
      if (
        addon.self.disabled ||
        opening !== token ||
        addon.tab.redux.state.scratchGui.editorTab.activeTabIndex !== 1 ||
        editor !== getPaintEditorStateNode() ||
        editor.props.imageId !== imageId ||
        addon.tab.redux.state.scratchPaint.undo !== undo
      )
        return false;
      const current = getVisiblePaintTargets(getTopLevelSelected(paper));
      return (
        current.length === selected.length && selected.every((item, i) => current[i] === item && item.isInserted())
      );
    };
  }

  const preparePaintedCutter = async (paper, cutters) => {
    const token = ++opening;
    const selected = getVisiblePaintTargets(getTopLevelSelected(paper));
    const editor = getPaintEditorStateNode();
    if (!editor) return null;
    const current = watchSelection(editor, paper, selected, token);
    try {
      // The Worker sees these leaves individually. Their containing groups
      // must not hide, mask or blend paint that it would otherwise capture.
      for (const cutter of cutters) {
        for (let p = cutter.parent; p && !(p instanceof paper.Layer); p = p.parent) {
          if (!p.visible || !p.opacity || p.blendMode !== "normal")
            throw new PaintOperationError("unsupported-paint", "Cutter belongs to a hidden or blended group");
        }
      }
      const service = await getService(paper);
      const region = await paintedUnion(paper, cutters, service);
      if (!current() || !region) return null;
      return operationPathsToPaperItem(paper, region.path.contours, null);
    } catch (error) {
      if (current()) throw error;
      return null;
    }
  };

  const performPaintedUnite = async () => {
    const token = ++opening;
    const paper = await addon.tab.traps.getPaper();
    const selected = getVisiblePaintTargets(getTopLevelSelected(paper));
    const editor = getPaintEditorStateNode();
    if (!editor || !selected.length) return;
    const current = watchSelection(editor, paper, selected, token);
    let region;
    try {
      const service = await getService(paper);
      if (!current()) return;
      region = await paintedUnion(paper, selected, service);
    } catch (error) {
      if (current()) throw error;
      return;
    }
    if (!current() || !region) return;
    // Applying a result changes the selection. Send any error from this
    // synchronous phase to the click handler even after the selection changes.
    const base = insertionAnchor(selected);
    const result = operationPathsToPaperItem(paper, region.path.contours, base.parent, {
      fillColor: region.color,
      strokeWidth: 0,
    });
    if (!result.insertBelow(base)) throw new Error("Could not insert the united shape");
    paper.project.deselectAll();
    for (const item of selected) item.remove();
    result.selected = true;
    commitPaintEdit();
  };

  async function performOffset(
    anchor,
    keepOriginal = false,
    sticker = false,
    sources,
    anchorRect = anchor.getBoundingClientRect()
  ) {
    const token = ++opening;
    notice.remove();
    let current = () => !addon.self.disabled && opening === token;
    try {
      const paper = await addon.tab.traps.getPaper();
      if (!current()) return;
      if (offset.anchor) {
        const sameAnchor = offset.anchor === anchor;
        offset.close(true);
        if (sameAnchor) return;
      }
      const selected = sources ?? getVisiblePaintTargets(getTopLevelSelected(paper));
      const editor = getPaintEditorStateNode();
      if (!editor || !selected.length) return;
      current = watchSelection(editor, paper, selected, token);
      const firstDeadline = sticker ? performance.now() + PANEL_RENDER_MS : null;
      const service = await getService(paper);
      let region;
      if (sticker) {
        region = await paintedUnion(paper, selected, service, {
          forSticker: true,
          budgetMs: firstDeadline - performance.now(),
        });
        if (!region) return;
      }
      if (!current()) return;
      offset.open({ editor, paper, service, anchor, anchorRect, selected, keepOriginal, region, firstDeadline });
    } catch (error) {
      if (current()) reportPaintFailure(error, anchorRect);
    }
  }

  const offset = createOffsetControls({
    addon,
    msg,
    performOffset,
    getPaintEditorStateNode,
    syncSelectionDecoration,
    commitPaintEdit,
    deferUpdateButtonStates,
    reportPaintFailure,
  });
  const updateOutlineButton = initOutlineStroke({
    addon,
    msg,
    getService,
    getPaintEditorStateNode,
    commitPaintEdit,
    deferUpdateButtonStates,
    watchSelection: (editor, paper, selected) => watchSelection(editor, paper, selected, ++opening),
    reportPaintFailure,
  });
  addon.self.addEventListener("disabled", () => {
    offset.close(false);
    opening++;
    notice.remove();
    // If the script is still downloading, dispose that service as soon as it
    // becomes available. Re-enabling can immediately start a fresh service.
    servicePromise?.then(
      (service) => service.dispose(),
      () => {}
    );
    servicePromise = null;
  });
  return { performOffset, performPaintedUnite, preparePaintedCutter, reportPaintFailure, updateOutlineButton };
}
