import { createOffsetControls, PANEL_RENDER_MS } from "./offset-controls.js";
import { initOutlineStroke } from "./outline-stroke.js";
import { getVisiblePaintTargets } from "./paper-helpers.js";
import { paintedUnion, insertionAnchor } from "./painted-union.js";
import { operationPathsToPaperItem, VectorOffsetService } from "./vector-offset-service.js";

// Both toolbar layouts use the same Worker, editor selection and Undo boundary.
export function createPaintActions({ addon, msg, deferUpdateButtonStates, getPaintEditorStateNode }) {
  let servicePromise = null;
  function getService(paper) {
    if (!servicePromise) {
      const request = VectorOffsetService.create(paper);
      servicePromise = request;
      request.catch(() => {
        if (servicePromise === request) servicePromise = null;
      });
    }
    return servicePromise;
  }

  // Sync selected-items Redux state from current paper selection so the
  // selection decoration UI redraws, without committing an undo snapshot.
  const syncSelectionDecoration = () => {
    const stateNode = getPaintEditorStateNode();
    if (typeof stateNode?.props?.setSelectedItems === "function") {
      stateNode.props.setSelectedItems(stateNode.props.format);
    }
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
    console.warn("[paint-boolean-ops] Shape operation", error);
    notice.textContent = msg(error.message === "unsupported-paint" ? "paint-unsupported" : "paint-incomplete");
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
      const current = getVisiblePaintTargets(paper);
      return (
        current.length === selected.length && selected.every((item, i) => current[i] === item && item.isInserted())
      );
    };
  }

  const preparePaintedCutter = async (paper, cutters) => {
    const token = ++opening;
    const selected = getVisiblePaintTargets(paper);
    const editor = getPaintEditorStateNode();
    if (!editor) return null;
    const current = watchSelection(editor, paper, selected, token);
    try {
      // The Worker sees these leaves individually. Their containing groups
      // must not hide, mask or blend paint that it would otherwise capture.
      for (const cutter of cutters) {
        for (let p = cutter.parent; p && !(p instanceof paper.Layer); p = p.parent) {
          if (!p.visible || !p.opacity || p.clipped || p.blendMode !== "normal") throw Error("unsupported-paint");
        }
      }
      const service = await getService(paper);
      const region = await paintedUnion(paper, cutters, service);
      if (!current()) return null;
      return operationPathsToPaperItem(paper, region.path.contours, null);
    } catch (error) {
      if (current()) throw error;
      return null;
    }
  };

  const performPaintedUnite = async (anchor) => {
    const rect = anchor.getBoundingClientRect();
    const token = ++opening;
    const paper = await addon.tab.traps.getPaper();
    const selected = getVisiblePaintTargets(paper);
    const editor = getPaintEditorStateNode();
    if (!editor || !selected.length) return;
    const current = watchSelection(editor, paper, selected, token);
    try {
      const service = await getService(paper);
      const region = await paintedUnion(paper, selected, service);
      if (!current()) return;
      const base = insertionAnchor(selected);
      const result = operationPathsToPaperItem(paper, region.path.contours, base.parent, {
        fillColor: region.color,
        strokeWidth: 0,
      });
      result.insertBelow(base);
      paper.project.deselectAll();
      for (const item of selected) item.remove();
      result.selected = true;
      commitPaintEdit();
    } catch (error) {
      if (current()) reportPaintFailure(error, rect);
    }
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
    const paper = await addon.tab.traps.getPaper();
    if (offset.anchor) {
      const sameAnchor = offset.anchor === anchor;
      offset.close(true);
      if (sameAnchor) return;
    }
    const selected = sources ?? getVisiblePaintTargets(paper);
    const editor = getPaintEditorStateNode();
    if (!editor || !selected.length) return;
    const current = watchSelection(editor, paper, selected, token);
    let service, region;
    const firstDeadline = sticker ? performance.now() + PANEL_RENDER_MS : null;
    try {
      service = await getService(paper);
      if (sticker) {
        region = await paintedUnion(paper, selected, service, {
          forSticker: true,
          budgetMs: firstDeadline - performance.now(),
        });
      }
    } catch (error) {
      if (current()) reportPaintFailure(error, anchorRect);
      return;
    }
    if (!current()) return;
    offset.open({ editor, paper, service, anchor, anchorRect, selected, keepOriginal, region, firstDeadline });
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
  });
  addon.self.addEventListener("disabled", () => {
    offset.close(false);
    opening++;
    notice.remove();
    servicePromise?.then(
      (service) => service.dispose(),
      () => {}
    );
    servicePromise = null;
  });
  return { performOffset, performPaintedUnite, preparePaintedCutter, reportPaintFailure, updateOutlineButton };
}
