import { inspectPath } from "./path-corners.js";
import { applyDrag, prepareDrag } from "./corner-drag.js";

export default async function ({ addon }) {
  addon.tab.redux.initialize();

  // ── Tool state ─────────────────────────────────────────────────────────
  // Corner rounding is a passive overlay on top of scratch-paint's native Reshape
  // tool: active whenever Reshape mode is selected on a vector costume. Reshape
  // keeps full ownership of canvas interaction (selecting shapes, dragging points/
  // handles, box-select); we only draw corner-rounding widgets on top of whatever
  // it has selected and let the user drag them directly.
  let paper = null;
  let corners = [];
  let lastDraggedCorner = null; // rendered last (on top) in SVG z-order
  let activeDragCorner = null;
  let groupDragActive = false;
  let models = new Map();
  let overlayActive = false;
  let finishDrag = null;
  let viewSyncFrame;

  // ── SVG overlay refs ───────────────────────────────────────────────────
  // The widget circles are DOM SVG elements sitting on top of the paper canvas,
  // never part of the paper project — so they can never leak into undo snapshots.
  let overlaySvg = null;
  let canvas = null;
  let canvasContainer = null;

  // ── Constants ──────────────────────────────────────────────────────────
  // Minimum on-screen distance (px) between a corner's widget and its tip when at
  // rest — see widgetPt() below.
  const MIN_WIDGET_OFFSET_PX = 16;
  // Corner widget appearance, in screen pixels.
  const WIDGET_BLUE = "#388fe5";
  // Solid white halo behind the selected circle for contrast against busy
  // backgrounds, without darkening/muddying its pure blue fill. Unselected
  // widgets keep the original darker drop-shadow halo.
  const WIDGET_HALO_FILL_SELECTED = "white";
  const WIDGET_HALO_FILL_UNSELECTED = "rgba(0,0,0,0.12)";
  const WIDGET_RADIUS_SELECTED = 4;
  const WIDGET_HALO_RADIUS_SELECTED = 6;
  const WIDGET_RADIUS_UNSELECTED = 3.5;
  const WIDGET_HALO_RADIUS_UNSELECTED = 5;
  // Invisible hit target so clicks within this distance of any widget centre
  // register as a widget click rather than falling through to the canvas.
  const WIDGET_HIT_RADIUS = 8;

  // Handle position in Paper coordinates.
  // Circle centre is at distance r/sin(α/2) from the corner tip along the bisector.
  //
  // At rest (not the corner actively being dragged), the widget is pushed out to a
  // minimum on-screen distance so it never sits exactly on top of the corner tip —
  // e.g. at radius 0. While a corner is being dragged it ignores that minimum and
  // tracks the fitted radius, even if the pointer moves beyond the available edge.
  //
  // That minimum is capped to the distance the corner's own maxRadius would place
  // it at — otherwise a corner with short adjacent edges would push its widget out
  // past the point it could ever actually be rounded to, making it look disconnected
  // from the shape.
  const widgetPt = (corner) => {
    const exactPt =
      corner.radius === 0
        ? corner.origCorner.clone()
        : corner.origCorner.add(corner.bisector.multiply(corner.radius / corner.sinHalfAngle));
    if (corner === activeDragCorner) return exactPt;
    const minDist = Math.min(MIN_WIDGET_OFFSET_PX / paper.view.zoom, corner.maxRadius / corner.sinHalfAngle);
    if (exactPt.subtract(corner.origCorner).length >= minDist) return exactPt;
    return corner.origCorner.add(corner.bisector.multiply(minDist));
  };

  // ── Coordinate conversion (same pattern as paint-gradient-editor) ──────
  // Convert a paper-space Point → SVG pixel position within canvasContainer.
  const toSVG = (pt) => {
    const vp = paper.view.projectToView(pt);
    return { x: vp.x + canvas.offsetLeft, y: vp.y + canvas.offsetTop };
  };
  // Convert a DOM clientX/clientY → paper-space Point.
  const toProject = (clientX, clientY) => {
    const rect = canvas.getBoundingClientRect();
    return paper.view.viewToProject(new paper.Point(clientX - rect.left, clientY - rect.top));
  };

  // ── Corner detection ───────────────────────────────────────────────────
  // Capture the artwork before a drag. Native Reshape selection still decides
  // which widgets to show, including both endpoints of an existing rounding.
  const scanCorners = () => {
    corners = [];
    models = new Map();
    for (const item of paper.project.selectedItems) {
      if (!item.layer?.data?.isPaintingLayer) continue;
      // Reshape can select a single inner contour without selecting its compound parent.
      const paths = item instanceof paper.CompoundPath ? item.children : item instanceof paper.Path ? [item] : [];
      for (const path of paths) {
        if (models.has(path)) continue;
        const model = inspectPath(paper, path);
        models.set(path, model);
        const selected = model.corners.filter((c) => {
          const next = (c.segIndex + 1) % model.segments.length;
          return model.selection[c.segIndex] || (c.isArc && model.selection[next]);
        });
        // Use the native point selection when it contains a corner. Selecting the shape
        // itself (or just a smooth point) makes every eligible corner on this contour available.
        corners.push(...(selected.length ? selected : model.corners));
      }
    }
  };

  // ── SVG widget overlay ─────────────────────────────────────────────────
  // Circles are DOM SVG elements — completely invisible to paper.project.exportJSON()
  // and therefore can never contaminate undo/redo snapshots.
  const svgNS = "http://www.w3.org/2000/svg";
  const svgEl = (tag, attrs = {}) => {
    const el = document.createElementNS(svgNS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    return el;
  };
  const moveTo = (el, x, y) => el.setAttribute("transform", `translate(${x},${y})`);

  // Create the <svg> element and attach it to canvasContainer.
  // overflow:hidden clips widgets to the visible canvas area — scratch-paint's own
  // .canvas-container is overflow:visible, so without this, panning a corner off
  // the edge of the canvas leaves its widget rendered on top of the mode-selector
  // / color-picker panels instead of disappearing along with the shape.
  const buildOverlaySvg = () => {
    const svg = document.createElementNS(svgNS, "svg");
    svg.style.cssText =
      "position:absolute;top:0;left:0;width:100%;height:100%;pointer-events:none;overflow:hidden;z-index:10";
    addon.tab.displayNoneWhileDisabled(svg);
    canvasContainer.appendChild(svg);
    return svg;
  };

  // Rebuild all corner widget circles inside overlaySvg.
  // Each corner gets a <g> with a drop-shadow and a main circle.
  // The <g> owns its own mousedown → doc mousemove/mouseup drag closure.
  const drawWidgets = () => {
    if (!overlaySvg) return;
    while (overlaySvg.firstChild) overlaySvg.removeChild(overlaySvg.firstChild);

    // While a drag is in progress, hide every handle except the one actually
    // being dragged so stationary handles don't clutter the view — they
    // reappear once the mouse is released.
    const visibleCorners = activeDragCorner ? corners.filter((c) => c === activeDragCorner) : corners;

    // Render lastDraggedCorner last so it sits on top in SVG z-order.
    // This ensures the user always grabs the most-recently-touched handle
    // when handles overlap at maximum rounding.
    const orderedCorners =
      lastDraggedCorner && visibleCorners.includes(lastDraggedCorner)
        ? [...visibleCorners.filter((c) => c !== lastDraggedCorner), lastDraggedCorner]
        : visibleCorners;

    for (const corner of orderedCorners) {
      const { x, y } = toSVG(widgetPt(corner));
      const g = document.createElementNS(svgNS, "g");
      g.style.cssText = "pointer-events:all;cursor:pointer";
      moveTo(g, x, y);

      // Drop-shadow ring, then main circle — matching Adobe-style anchor points
      // but in Scratch's blue. Selected: solid blue circle. Unselected: plain
      // white circle with a thin blue outline.
      // During a group drag the grabbed handle also uses the selected appearance.
      if (corner.selected || groupDragActive) {
        g.appendChild(svgEl("circle", { r: WIDGET_HALO_RADIUS_SELECTED, fill: WIDGET_HALO_FILL_SELECTED }));
        g.appendChild(svgEl("circle", { r: WIDGET_RADIUS_SELECTED, fill: WIDGET_BLUE }));
      } else {
        g.appendChild(svgEl("circle", { r: WIDGET_HALO_RADIUS_UNSELECTED, fill: WIDGET_HALO_FILL_UNSELECTED }));
        g.appendChild(
          svgEl("circle", { r: WIDGET_RADIUS_UNSELECTED, fill: "white", stroke: WIDGET_BLUE, "stroke-width": 1.5 })
        );
      }
      // Enlarged invisible hit target so clicks within WIDGET_HIT_RADIUS of any
      // widget centre register as a widget click rather than falling through to
      // the canvas.
      g.appendChild(svgEl("circle", { r: WIDGET_HIT_RADIUS, fill: "transparent" }));

      // ── Drag handling ─────────────────────────────────────────────────
      // The <g> element sits above the canvas (pointer-events:all), so SVG
      // mousedown stops the event reaching paper.js entirely — no shared flag needed.
      g.addEventListener("mousedown", (e) => {
        if (addon.self.disabled || finishDrag || e.button !== 0) return;
        e.stopPropagation();
        e.preventDefault();

        // The hit circle is WIDGET_HIT_RADIUS and handles may overlap, so find
        // whichever corner centre is closest to the click — that is the one the
        // user intended to target.
        const svgRect = overlaySvg.getBoundingClientRect();
        const cx = e.clientX - svgRect.left;
        const cy = e.clientY - svgRect.top;
        let activeCorner = corner;
        let closestDist = Math.hypot(cx - x, cy - y);
        for (const c of corners) {
          const p = toSVG(widgetPt(c));
          const d = Math.hypot(cx - p.x, cy - p.y);
          if (d < closestDist) {
            closestDist = d;
            activeCorner = c;
          }
        }

        // Remember whether this corner was already selected before the click.
        // Dragging an already-selected corner keeps the existing (possibly multi-)
        // selection moving together; dragging an unselected corner — regardless of
        // what else happens to be selected — shapes every corner together instead,
        // since there's nothing meaningful to narrow a fresh single-corner drag to.
        // Shift-click is the only way to build/adjust an explicit multi-selection.
        const wasSelected = activeCorner.selected;
        lastDraggedCorner = activeCorner;

        if (e.shiftKey) {
          activeCorner.selected = !activeCorner.selected;
        }
        const dragCorner = activeCorner;
        // A plain press might still become a click. Narrow the selection on release
        // only if the pointer didn't drag.
        const dragAll = !e.shiftKey && !wasSelected;
        const mouseStart = toProject(e.clientX, e.clientY);
        let didDrag = false;

        // Snapshot each affected corner's radius at drag start so, once dragging,
        // every affected corner moves by the same delta as dragCorner — preserving
        // each corner's individual rounding instead of snapping them all to the
        // same absolute radius.
        for (const c of corners) c.startRadius = c.radius;

        const drags = [];
        for (const [path, model] of models) {
          const moving = corners.filter((c) => c.pathItem === path && (dragAll || c.selected));
          if (moving.length) drags.push({ model, moving });
        }

        const onMove = (ev) => {
          if (addon.self.disabled) return;
          if (!didDrag) {
            if (Math.hypot(ev.clientX - e.clientX, ev.clientY - e.clientY) < 1) return;
            for (const drag of drags) drag.edits = prepareDrag(drag.model, drag.moving);
            didDrag = true;
          }
          activeDragCorner = dragCorner;
          groupDragActive = dragAll;
          const pt = toProject(ev.clientX, ev.clientY);
          // Drag an existing rounding relative to where it was grabbed. This
          // also lets an off-centre or hand-edited handle start without a jump.
          const origin = dragCorner.isArc ? mouseStart : dragCorner.origCorner;
          // Each corner gets the same change in radius. Keep the pointer delta
          // even when the grabbed corner reaches its limit: the rest can still move.
          const delta = pt.subtract(origin).dot(dragCorner.bisector) * dragCorner.sinHalfAngle;
          for (const { model, edits } of drags) {
            for (const { corner } of edits)
              corner.radius = Math.max(0, Math.min(corner.startRadius + delta, corner.maxRadius));
            applyDrag(model, edits);
          }
          drawWidgets();
          paper.view.update();
        };

        const onUp = () => endGesture(true);
        const endGesture = (commit) => {
          finishDrag = null;
          document.removeEventListener("mousemove", onMove);
          document.removeEventListener("mouseup", onUp);
          activeDragCorner = null;
          groupDragActive = false;
          if (!commit) return;
          if (!didDrag && !e.shiftKey) {
            // Pure click (no drag): select just this corner, whether it was
            // already selected (narrowing a multi-selection) or not (starting
            // a fresh one), so a following drag targets only it.
            for (const c of corners) c.selected = false;
            activeCorner.selected = true;
          }
          if (didDrag && drags.some(({ model }) => model.hasPreview)) {
            triggerUpdateImage();
            rescanKeepingSelection(dragAll);
          }
          drawWidgets();
        };

        finishDrag = endGesture;
        // Track the gesture outside the handle until release, including outside the canvas.
        document.addEventListener("mousemove", onMove);
        document.addEventListener("mouseup", onUp);
        drawWidgets(); // reflect new selection state immediately
      });

      overlaySvg.appendChild(g);
    }
  };

  // ── Undo snapshot (identical pattern to paint-boolean-ops) ────────────
  // Commit one native undo step for the whole gesture.
  const triggerUpdateImage = () => {
    const el = document.querySelector("[class*='paint-editor_canvas-container_']");
    if (!el) return;
    let fiber = el[addon.tab.traps.getInternalKey(el)];
    while (fiber && typeof fiber.stateNode?.handleUpdateImage !== "function") fiber = fiber.return;
    if (typeof fiber?.stateNode?.handleUpdateImage === "function") fiber.stateNode.handleUpdateImage();
  };

  // ── Tool lifecycle ─────────────────────────────────────────────────────
  // Corner rounding is purely a passive overlay on scratch-paint's native
  // Reshape tool — there is no separate mode or toolbar button. It starts
  // whenever Reshape mode is selected on a vector costume, and stops when
  // Reshape is exited, the format switches to bitmap, or the addon is disabled.
  const shouldShowOverlay = () => {
    const { scratchPaint, scratchGui } = addon.tab.redux.state ?? {};
    const tabIndex = scratchGui?.editorTab?.activeTabIndex;
    return (
      !addon.self.disabled &&
      (tabIndex === undefined || tabIndex === 1) &&
      scratchPaint?.mode === "RESHAPE" &&
      scratchPaint.format !== "BITMAP" &&
      scratchPaint.format !== "BITMAP_SKIP_CONVERT"
    );
  };

  const resetOverlayState = () => {
    // Hide (not remove) the SVG so it can be reused next activation.
    while (overlaySvg.firstChild) overlaySvg.removeChild(overlaySvg.firstChild);
    overlaySvg.style.display = "none";
    corners = [];
    lastDraggedCorner = null;
    activeDragCorner = null;
    groupDragActive = false;
    models = new Map();
  };

  // Reposition widgets when the user zooms or pans (paper.view.matrix changes).
  // Mirrors the same rAF pattern used by paint-gradient-editor.
  const startViewSyncLoop = () => {
    let lastViewKey = "";
    const loop = () => {
      if (!overlayActive) return;
      const m = paper.view.matrix;
      const viewKey = `${m.a.toFixed(3)},${m.tx.toFixed(1)},${m.ty.toFixed(1)}`;
      if (viewKey !== lastViewKey) {
        lastViewKey = viewKey;
        drawWidgets();
      }
      viewSyncFrame = requestAnimationFrame(loop);
    };
    viewSyncFrame = requestAnimationFrame(loop);
  };

  // Rounding splits an anchor in two and unrounding merges them again. Segment
  // indices can shift, so match the selected handle by its path and original tip.
  const rescanKeepingSelection = (clearSelection = false) => {
    const previousSelection = clearSelection ? [] : corners.filter((c) => c.selected);
    const last = lastDraggedCorner;
    scanCorners();
    const matches = (a, b) => a.pathItem === b.pathItem && a.origCorner.isClose(b.origCorner, 1);
    lastDraggedCorner = last && corners.find((c) => matches(last, c));
    for (const c of corners) {
      c.selected = previousSelection.some((old) => matches(old, c));
    }
  };

  // Hide the overlay the moment the user interacts directly with the canvas
  // (Reshape's own point/handle/whole-shape dragging) and only rescan + reveal
  // it again once they release the mouse. Native drags can change the artwork
  // without a Redux selection action. Rescanning mid-gesture causes flicker,
  // so refresh from the final geometry on release.
  const handleCanvasMouseDown = () => {
    overlaySvg.style.display = "none";
    const onRelease = () => {
      document.removeEventListener("mouseup", onRelease);
      if (!overlayActive) return;
      rescanKeepingSelection();
      drawWidgets();
      overlaySvg.style.display = "";
    };
    document.addEventListener("mouseup", onRelease);
  };

  const startOverlay = async () => {
    if (overlayActive) return;
    const scope = await addon.tab.traps.getPaper();
    // The tab or tool can change while the paint editor is mounting.
    if (!scope || overlayActive || !shouldShowOverlay()) return;
    paper = scope;
    canvasContainer = document.querySelector("[class*='paint-editor_canvas-container_']");
    canvas = canvasContainer?.querySelector("canvas");
    if (!canvasContainer || !canvas) return;

    overlayActive = true;
    scanCorners();
    if (!overlaySvg || !canvasContainer.contains(overlaySvg)) {
      overlaySvg = buildOverlaySvg();
    }
    overlaySvg.style.display = "";
    drawWidgets();
    canvas.addEventListener("mousedown", handleCanvasMouseDown);
    startViewSyncLoop();
  };

  const stopOverlay = () => {
    if (!overlayActive) return;
    finishDrag?.(true);
    cancelAnimationFrame(viewSyncFrame);
    if (canvas) canvas.removeEventListener("mousedown", handleCanvasMouseDown);
    resetOverlayState();
    overlayActive = false;
  };

  const syncOverlay = () => {
    if (shouldShowOverlay()) startOverlay();
    else stopOverlay();
  };

  // ── Redux listener ──────────────────────────────────────────────────────
  addon.tab.redux.addEventListener("statechanged", ({ detail }) => {
    const type = detail.action?.type;
    if (
      type === "scratch-paint/modes/CHANGE_MODE" ||
      type === "scratch-gui/navigation/ACTIVATE_TAB" ||
      type === "scratch-paint/formats/CHANGE_FORMAT"
    ) {
      syncOverlay();
    } else if (type === "scratch-paint/undo/UNDO" || type === "scratch-paint/undo/REDO") {
      // scratch-paint's _restore() reimports the paper project from JSON.
      // The SVG overlay is DOM-only so it survives untouched.
      // Wait one frame for paper.js to finish restoring, then rescan.
      if (!overlayActive) return;
      finishDrag?.(false);
      requestAnimationFrame(() => {
        if (!overlayActive) return;
        rescanKeepingSelection();
        drawWidgets();
      });
    } else if (type === "scratch-paint/select/CHANGE_SELECTED_ITEMS") {
      // Skip while a corner widget is being interactively dragged so we don't
      // clobber the in-progress drag's corner state.
      if (!overlayActive || activeDragCorner) return;
      // A shape-selection change (different shape, or shape added/removed from
      // a multi-select) always starts fresh with every corner deselected —
      // scanCorners() already defaults every corner to unselected.
      scanCorners();
      drawWidgets();
    }
  });

  addon.self.addEventListener("disabled", stopOverlay);
  addon.self.addEventListener("reenabled", syncOverlay);
  syncOverlay();
}
