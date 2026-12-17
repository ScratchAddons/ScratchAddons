import { createFillContextClamp } from "./fill-context-clamp.js";
import { eventTarget as paperColorEventTarget } from "../../editor-dark-mode/paper-color-events.js";

export function createCanvasAdjuster(addon, paper) {
  // Scratch removes the Paper project when the costume editor unmounts. VM and
  // Redux events can still arrive before its replacement project is ready.
  const getLayer = (key) => paper.project?.layers.find((l) => l?.data?.[key]);
  const getBgLayer = () => getLayer("isBackgroundGuideLayer");
  const getOutlineLayer = () => getLayer("isOutlineLayer");
  const getGuideLayer = () => getLayer("isGuideLayer");
  const isReady = () => Boolean(getBgLayer()?.bitmapBackground && getOutlineLayer());
  const colorToCss = (color, fallback) => color?.toCSS?.(true) || color?.toCSS?.() || color || fallback;
  const getCanvasColors = () => {
    const bg = getBgLayer();
    const artboard = bg?.vectorBackground?._children?.[1]?._children?.[0]?.fillColor;
    const checker = bg?.vectorBackground?._children?.[1]?._children?.[1]?.fillColor;
    return {
      artboard: colorToCss(artboard, "#fff"),
      checker: colorToCss(checker, "#D9E3F2"),
    };
  };

  let adjustedProject = null;
  const boundViews = new WeakSet();
  let originalBg = null,
    originalOutline = null,
    bgCenter = null,
    outlineCenter = null;
  let lastEnabledSize = null,
    lastChecker = null,
    gateInstalled = false,
    helpersHidden = false,
    paperColorListenerAttached = false,
    lastThemeSignature = null;
  let viewFitFrame = 0;
  const getAllowedRect = () => getOutlineLayer()?.data?.artboardRect || null;
  const fillContextClamp = createFillContextClamp(addon, paper, getAllowedRect);
  const resetProjectCache = () => {
    adjustedProject = null;
    originalBg = originalOutline = bgCenter = outlineCenter = null;
    lastEnabledSize = lastChecker = lastThemeSignature = null;
    helpersHidden = false;
  };
  const getThemeSignature = (colors) => `${colors.artboard}|${colors.checker}`;
  // Scratch can reorder Paper layers after editor actions like undo, so reassert
  // the pixel-mode layer order to keep the artboard border in front of the costume.
  const ensureLayerOrder = () => {
    const bg = getBgLayer();
    const outline = getOutlineLayer();
    const guide = getGuideLayer();
    bg?.sendToBack?.();
    outline?.bringToFront?.();
    guide?.bringToFront?.();
  };

  const makeChecker = (w, h, size, colors) => {
    const [cols, rows] = [Math.ceil(w / size), Math.ceil(h / size)];
    const base = new paper.Shape.Rectangle([0, 0], [cols, rows]);
    base.fillColor = colors.artboard;

    // Match Scratch Paint's checkerboard builder:
    // https://github.com/LLK/scratch-paint/blob/develop/src/helper/layer.js#L179-L214
    // and its bitmap background usage:
    // https://github.com/LLK/scratch-paint/blob/develop/src/helper/layer.js#L311-L319
    // The zig-zag path plus evenodd fill recreates alternating dark squares
    // across the grid without creating one Paper rectangle per cell.
    const points = [];
    let x = 0,
      y = 0;
    while (x < cols) {
      points.push([x, y]);
      x++;
      points.push([x, y]);
      y = y ? 0 : rows;
    }
    y = rows - 1;
    x = cols;
    while (y > 0) {
      points.push([x, y]);
      x = x ? 0 : cols;
      points.push([x, y]);
      y--;
    }
    const dark = new paper.Path(points);
    dark.fillRule = "evenodd";
    dark.fillColor = colors.checker;

    const mask = new paper.Shape.Rectangle(new paper.Rectangle(0, 0, w / size, h / size));
    mask.clipMask = true;
    const group = new paper.Group([base, dark, mask]);
    group.scale(size);
    group.guide = true;
    group.locked = true;
    return group;
  };

  const makeOutline = (w, h, colors) => {
    const r = new paper.Rectangle(0, 0, w, h);
    const white = new paper.Shape.Rectangle(r.expand(2));
    const blue = new paper.Shape.Rectangle(r.expand(6));
    Object.assign(white, { strokeWidth: 2, strokeColor: colors.artboard, guide: true });
    Object.assign(blue, { strokeWidth: 2, strokeColor: "#4280D7", opacity: 0.25, guide: true });
    return [white, blue];
  };

  const OUTLINE_FIT_MARGIN = 12,
    FIT_PADDING_RATIO = 0.95;
  const fitViewToArtboard = (w, h) => {
    const view = paper?.view;
    if (!view) return;
    cancelAnimationFrame(viewFitFrame);
    viewFitFrame = requestAnimationFrame(() => {
      const artboard = getAllowedRect();
      if (paper.view !== view || addon.self.disabled || artboard?.width !== w || artboard.height !== h) return;
      const rect = view.element?.getBoundingClientRect?.();
      const [availW, availH] = [rect?.width || view.size?.width || 0, rect?.height || view.size?.height || 0];
      if (!availW || !availH) return;
      const zoom = Math.min(availW / (w + OUTLINE_FIT_MARGIN), availH / (h + OUTLINE_FIT_MARGIN)) * FIT_PADDING_RATIO;
      if (Number.isFinite(zoom) && zoom > 0) {
        view.zoom = zoom;
        if (outlineCenter) view.center = outlineCenter.clone();
        // Directly setting Paper's zoom bypasses Scratch Paint's resizeCrosshair.
        // Keep both the centre mark and the drag guide at 16 screen pixels.
        for (const layer of [getBgLayer(), getLayer("isDragCrosshairLayer")]) {
          const crosshair = layer?.dragCrosshair;
          if (crosshair?.bounds.width) crosshair.scale(16 / (crosshair.bounds.width * zoom));
        }
        view.update?.();
        addon.tab.redux.dispatch({ type: "scratch-paint/view/UPDATE_VIEW_BOUNDS", viewBounds: view.matrix.clone() });
      }
    });
  };

  function wrapToolOnce(tool) {
    if (!tool || tool.__gated || !tool.onMouseDown) return;
    tool.__gated = true;
    const [down, drag, up] = [tool.onMouseDown, tool.onMouseDrag, tool.onMouseUp];
    const reset = (t) => {
      t.__strokeBlocked = false;
      t.__paused = false;
      t.__lastInsidePoint = null;
    };

    tool.onMouseDown = function (evt) {
      if (addon.self.disabled) return down?.call(this, evt);
      const rect = getAllowedRect();
      if (!rect || !down) return down?.call(this, evt);
      // Track whether the active stroke starts inside the artboard so drags can
      // pause outside the rect and resume from the last valid point on re-entry.
      this.__strokeBlocked = !rect.contains(evt.point);
      this.__paused = false;
      this.__lastInsidePoint = rect.contains(evt.point) ? evt.point.clone() : null;
      if (this.__strokeBlocked) return paper.project.selectedItems.length > 0 ? down.call(this, evt) : undefined;
      return down.call(this, evt);
    };

    tool.onMouseDrag = function (evt) {
      if (addon.self.disabled) return drag?.call(this, evt);
      const rect = getAllowedRect();
      if (!rect) return drag?.call(this, evt);
      if (this.__strokeBlocked) return;
      if (rect.contains(evt.point)) {
        if (this.__paused && down) {
          this.__paused = false;
          down.call(this, evt);
        }
        this.__lastInsidePoint = evt.point.clone();
        return drag?.call(this, evt);
      }
      if (!this.__paused && up && this.__lastInsidePoint) up.call(this, { ...evt, point: this.__lastInsidePoint });
      this.__paused = true;
    };

    tool.onMouseUp = function (evt) {
      if (addon.self.disabled) return up?.call(this, evt);
      const rect = getAllowedRect();
      if (!rect) return up?.call(this, evt);
      if (this.__strokeBlocked) return reset(this);
      if (rect.contains(evt.point)) {
        const res = up?.call(this, evt);
        reset(this);
        return res;
      }
      reset(this);
    };
  }

  function installToolGate() {
    if (gateInstalled) return;
    gateInstalled = true;
    const origActivate = paper.Tool.prototype.activate;
    paper.Tool.prototype.activate = function (...args) {
      const res = origActivate.apply(this, args);
      if (!addon.self.disabled) wrapToolOnce(this);
      return res;
    };
    if (paper.tool) wrapToolOnce(paper.tool);
  }

  // Scratch assumes a fixed ratio between pointer movement and workspace
  // units. The thumb actually represents the current view at any zoom.
  const startScrollbarDrag = (event) => {
    if (addon.self.disabled || !getAllowedRect() || event.button > 0) return;
    const thumb = event.target.closest('[class*="scrollable-canvas_"][class*="-scrollbar-hitbox_"]');
    if (!thumb) return;
    const horizontal = thumb.className.includes("horizontal");
    const dimension = horizontal ? "width" : "height";
    const edge = horizontal ? "left" : "top";
    const coordinate = horizontal ? "clientX" : "clientY";
    const trackLength = thumb.parentElement.getBoundingClientRect()[dimension];
    // Scratch positions and sizes the thumb in percentages. Measuring the
    // rendered thumb magnifies subpixel rounding over a long, zoomed-in drag.
    const length = parseFloat(thumb.style[dimension]) / 100;
    const start = parseFloat(thumb.style[edge]) / 100;
    if (!trackLength || !length || !Number.isFinite(start)) return;
    const view = paper.view;
    const workspaceLength = view.bounds[dimension] / length;
    const initial = view.center.clone();
    const pointer = (e) => (e.touches?.[0] || e)[coordinate];
    const down = pointer(event);
    const move = (e) => {
      if (addon.self.disabled || view !== paper.view || !getAllowedRect()) return stop();
      const delta = (pointer(e) - down) / trackLength;
      const offset = Math.max(0, Math.min(1 - length, start + delta));
      const distance = (offset - start) * workspaceLength;
      view.center = initial.add(horizontal ? [distance, 0] : [0, distance]);
      addon.tab.redux.dispatch({ type: "scratch-paint/view/UPDATE_VIEW_BOUNDS", viewBounds: view.matrix.clone() });
      e.preventDefault();
    };
    const drag = new AbortController();
    const { signal } = drag;
    const stop = () => drag.abort();
    event.preventDefault();
    event.stopPropagation();
    window.addEventListener("mousemove", move, { signal });
    window.addEventListener("touchmove", move, { signal, passive: false });
    for (const type of ["mouseup", "touchend", "touchcancel", "blur"]) {
      window.addEventListener(type, stop, { signal });
    }
  };

  const installViewHandlers = () => {
    const view = paper.view;
    if (boundViews.has(view)) return;
    boundViews.add(view);
    const host = view.element.parentElement;
    host.addEventListener("mousedown", startScrollbarDrag, true);
    host.addEventListener("touchstart", startScrollbarDrag, { capture: true, passive: false });
    const setHelpers = (visible) =>
      getGuideLayer()?.children.forEach((ch) => ch?.data?.isHelperItem && (ch.visible = visible));

    view.on("mousedown", (e) => {
      if (addon.self.disabled || paper.view !== view) return;
      const rect = getAllowedRect();
      if (!rect || rect.contains(e.point)) {
        helpersHidden = false;
        return;
      }
      setHelpers(false);
      helpersHidden = true;
    });

    view.on("mouseup", () => {
      if (addon.self.disabled || paper.view !== view || !helpersHidden) return;
      helpersHidden = false;
      setHelpers(true);
    });
  };

  const installPaperColorListener = () => {
    if (paperColorListenerAttached) return;
    paperColorListenerAttached = true;
    paperColorEventTarget.addEventListener("change", () => {
      if (addon.self.disabled || !lastEnabledSize || !lastChecker) return;
      const bg = getBgLayer();
      if (bg?.bitmapBackground !== lastChecker) return;
      const signature = getThemeSignature(getCanvasColors());
      if (signature === lastThemeSignature) return;
      enable(lastEnabledSize.width, lastEnabledSize.height, { forceRebuild: true });
    });
  };

  const enable = (w, h, options = {}) => {
    if (!isReady()) return;
    if (paper.project !== adjustedProject) {
      resetProjectCache();
      adjustedProject = paper.project;
    }
    fillContextClamp.enable();
    const bg = getBgLayer();
    originalBg ||= bg.bitmapBackground;
    bgCenter ||= originalBg.position.clone();
    const forceRebuild = options.forceRebuild;

    const ol = getOutlineLayer();
    // Reuse the existing checker/outline when the artboard size and backing
    // Paper items still match; only rebuild when the size or theme actually changed.
    const canReuse =
      lastEnabledSize?.width === w &&
      lastEnabledSize?.height === h &&
      lastChecker?.parent === bg &&
      bg.bitmapBackground === lastChecker &&
      (!ol?.data?.artboardRect || (ol.data.artboardRect.width === w && ol.data.artboardRect.height === h));

    if (canReuse && !forceRebuild) {
      ensureLayerOrder();
      installToolGate();
      installViewHandlers();
      if (options.fitView) fitViewToArtboard(w, h);
      return;
    }

    const canvasColors = getCanvasColors();
    lastThemeSignature = getThemeSignature(canvasColors);
    // Hide the original bg rather than removing it from the scene so that
    // Paper.js internal rendering caches stay intact when it is shown again.
    if (bg.bitmapBackground === originalBg) {
      originalBg.visible = false;
    } else {
      bg.bitmapBackground.remove();
    }
    const g = makeChecker(w, h, 1, canvasColors);
    lastChecker = g;
    lastEnabledSize = { width: w, height: h };
    g.position = bgCenter;
    // Keep Scratch's centre mark above the replacement checkerboard.
    g.insertAbove(originalBg);
    bg.bitmapBackground = g;
    if (bg.vectorBackground) bg.vectorBackground.visible = false;

    if (ol) {
      if (!originalOutline) {
        outlineCenter = ol.bounds.center.clone();
        originalOutline = ol.removeChildren();
      } else ol.removeChildren();
      const [white, blue] = makeOutline(w, h, canvasColors);
      white.position = blue.position = outlineCenter;
      ol.addChildren([white, blue]);
      ol.data.artboardRect = new paper.Rectangle(
        outlineCenter.subtract(new paper.Point(w / 2, h / 2)),
        new paper.Size(w, h)
      );
    }

    ensureLayerOrder();
    installToolGate();
    installViewHandlers();
    installPaperColorListener();
    if (options.fitView) fitViewToArtboard(w, h);
  };

  const disable = () => {
    cancelAnimationFrame(viewFitFrame);
    fillContextClamp.disable();
    // Cached originals belong to one project only. Never restore them into a
    // replacement project, including when no event arrived during unmount.
    if (!paper.project || paper.project !== adjustedProject) {
      resetProjectCache();
      return;
    }
    const bg = getBgLayer();
    if (bg && originalBg) {
      if (bg.bitmapBackground !== originalBg) bg.bitmapBackground.remove();
      originalBg.visible = true;
      bg.bitmapBackground = originalBg;
    }
    const ol = getOutlineLayer();
    if (ol && originalOutline) {
      ol.removeChildren();
      ol.addChildren(originalOutline);
      delete ol.data.artboardRect;
    }
  };

  return { enable, disable, isReady };
}
