import { createOffsetPanel } from "./offset-panel.js";
import { captureOffsetArtwork, rebuildTree, referenceRadius, showOffsetOrigin } from "./offset-artwork.js";
import { traceTextContours } from "./painted-union.js";
import { completeOffsetFrame } from "./vector-offset-service.js";

// The scheduler has its own timeout grace. Keep the whole panel response under two seconds.
export const PANEL_RENDER_MS = 1800;
const STALE_RENDER_GRACE_MS = 90;
const PIXELS_PER_SLIDER_UNIT = 100;
const PIXEL_SLIDER_LIMIT = 50;
const UNIT_STORAGE_KEY = "sa:pbo:expand-mode";

export function createOffsetControls({
  addon,
  msg,
  performOffset,
  getPaintEditorStateNode,
  syncSelectionDecoration,
  commitPaintEdit,
  deferUpdateButtonStates,
  reportPaintFailure,
}) {
  const {
    panel,
    effectButtons,
    value: amountInput,
    unit,
    keepInput,
    colour,
    track,
    done,
    showMode,
  } = createOffsetPanel(msg);
  let sliderInput;
  for (const button of effectButtons)
    button.addEventListener("click", async () => {
      const session = activeSession;
      const sticker = button.dataset.effect === "sticker";
      if (!session || session.sticker === sticker) return;
      const keep = session.sticker ? session.keepOnOffset : session.keepOriginal;
      close(false);
      await performOffset(session.anchor, keep, sticker, session.sources, session.anchorRect);
    });
  // Colour changes only the backing's style. An in-flight Worker reply uses the same style on arrival.
  const updateBackingColour = () => {
    if (!activeSession?.sticker) return;
    const record = activeSession.records[0];
    record.tree.fillColor = colour.value;
    if (record.preview) record.preview.fillColor = colour.value;
  };
  colour.addEventListener("input", updateBackingColour);
  colour.addEventListener("change", updateBackingColour);

  const placeOffset = (item, original, keep, value) => {
    if (keep && value > 0) item.insertBelow(original);
    else item.insertAbove(original);
  };

  keepInput.addEventListener("change", () => {
    const session = activeSession;
    if (!session) return;
    session.keepOriginal = keepInput.checked;
    if (!session.completedFrame) return;
    for (const record of session.records) {
      record.original.visible = session.keepOriginal;
      if (record.preview)
        placeOffset(record.preview, record.original, session.keepOriginal, session.completedFrame.value);
    }
    syncSelectionDecoration();
  });

  let activeSession = null;
  let animationFrame = 0;
  let unitMode = "pixels";
  let editingAmount = false;
  const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
  const sliderMin = -1;
  const sliderMax = 1;
  const scaleFactor = (value) => (value <= 0 ? 1 + value : 2 ** value);
  const sizePercent = (value) => scaleFactor(value) * 100;
  const distanceFromRadius = (value, radius) => (scaleFactor(value) - 1) * radius;
  const pixelAmount = (value) => value * PIXELS_PER_SLIDER_UNIT;
  const sliderBounds = (mode) => {
    if (mode === "pixels") {
      const limit = PIXEL_SLIDER_LIMIT / PIXELS_PER_SLIDER_UNIT;
      return { min: activeSession?.sticker ? 0 : -limit, max: limit };
    }
    return { min: sliderMin, max: sliderMax };
  };
  const clampToSlider = (value, mode) => {
    const bounds = sliderBounds(mode);
    return clamp(value, bounds.min, bounds.max);
  };
  const updateSliderBounds = (mode) => {
    const bounds = sliderBounds(mode);
    sliderInput.min = String(bounds.min);
    sliderInput.max = String(bounds.max);
  };
  const readUnit = () => {
    try {
      const mode = globalThis.localStorage?.getItem(UNIT_STORAGE_KEY);
      return mode === "percent" ? "percent" : "pixels";
    } catch {
      return "pixels";
    }
  };
  const saveUnit = (mode) => {
    try {
      globalThis.localStorage?.setItem(UNIT_STORAGE_KEY, mode);
    } catch {
      // Ignore storage failures.
    }
  };
  const formatPixels = (value) => {
    const pxValue = Math.round(pixelAmount(value) * 100) / 100;
    return String(pxValue);
  };
  const formatPercent = (value) => `${Math.round(sizePercent(value))}`;
  const offsetDistance = (value, referenceRadius = null) => {
    if (unitMode === "pixels") {
      return pixelAmount(value);
    }
    if (!(Number.isFinite(referenceRadius) && referenceRadius > 0)) {
      return null;
    }
    return distanceFromRadius(value, referenceRadius);
  };
  const convertUnits = (value, nextMode, referenceRadius = null) => {
    const amount = offsetDistance(value, referenceRadius);
    if (!Number.isFinite(amount)) {
      return clamp(value, sliderMin, sliderMax);
    }
    if (nextMode === "pixels") {
      return clamp(amount / PIXELS_PER_SLIDER_UNIT, sliderMin, sliderMax);
    }
    if (!(Number.isFinite(referenceRadius) && referenceRadius > 0)) {
      return clamp(value, sliderMin, sliderMax);
    }
    const scale = amount / referenceRadius + 1;
    if (!(scale > 0)) {
      return sliderMin;
    }
    return clamp(scale <= 1 ? scale - 1 : Math.log2(scale), sliderMin, sliderMax);
  };
  const parseAmount = (inputValue) => {
    if (unitMode === "pixels") {
      const numeric = Number.parseFloat(inputValue.replace(/px/gi, "").trim());
      if (!Number.isFinite(numeric)) return null;
      return clamp(numeric / PIXELS_PER_SLIDER_UNIT, activeSession?.sticker ? 0 : -1, 1);
    }
    const numeric = Number.parseFloat(inputValue.replace(/%/g, "").trim());
    if (!(Number.isFinite(numeric) && numeric >= 0)) return null;
    const minPercent = sizePercent(sliderMin);
    const maxPercent = sizePercent(sliderMax);
    const clampedPercent = clamp(numeric, minPercent, maxPercent);
    return clamp(
      clampedPercent <= 100 ? clampedPercent / 100 - 1 : Math.log2(clampedPercent / 100),
      sliderMin,
      sliderMax
    );
  };
  const signatureFor = (value) => unitMode + ":" + value;

  const hasOffset = (value) => Math.abs(value) > 0.0001;

  const displayAmount = (value, force = false) => {
    const amount = unitMode === "pixels" ? formatPixels(value) : formatPercent(value);
    sliderInput?.setAttribute("aria-valuetext", amount + (unitMode === "pixels" ? " px" : "%"));
    if (!editingAmount || force) amountInput.value = amount;
  };
  unitMode = readUnit();
  displayAmount(0);

  const positionPanel = () => {
    if (!activeSession || !panel.isConnected) return;
    const live = activeSession.anchor.getBoundingClientRect();
    const rect = live.width ? live : activeSession.anchorRect;
    const top = Math.max(8, Math.min(window.innerHeight - panel.offsetHeight - 8, rect.bottom + 8));
    let left = rect.left;
    const maxLeft = Math.max(8, window.innerWidth - panel.offsetWidth - 8);
    left = Math.max(8, Math.min(left, maxLeft));
    panel.style.top = `${top}px`;
    panel.style.left = `${left}px`;
  };

  const removePreviews = () => {
    if (!activeSession) return;
    for (const record of activeSession.records) {
      record.preview?.remove();
      record.preview = null;
    }
  };

  /**
   * Render one latest-value sample in the numeric Worker. The previous preview
   * remains visible until every leaf in the new frame has finished.
   */
  const renderPreview = async (session, value, signature) => {
    const current = () => session === activeSession && signatureFor(session.value) === signature;

    if (!hasOffset(value)) {
      session.completedFrame = null;
      session.originGuide.visible = false;
      removePreviews();
      for (const record of session.records) {
        record.original.visible = true;
      }
      for (const source of session.sources) source.selected = true;
      syncSelectionDecoration();
      return;
    }

    const deadline = session.firstDeadline ?? performance.now() + PANEL_RENDER_MS;
    session.firstDeadline = null;
    const remaining = () => {
      const ms = deadline - performance.now();
      if (ms <= 0) throw Error("budget-exceeded");
      return ms;
    };
    try {
      for (const leaf of session.text) {
        if (!leaf.template.path) {
          // Ordinary Offset restores the original stroke style on the new glyph boundary.
          const contours = await traceTextContours(
            leaf.source,
            { hasFill: true, hasStroke: false },
            session.service,
            remaining
          );
          leaf.template.path = { contours, fillRule: "nonzero" };
          if (!current()) return;
        }
      }
      const jobs = session.leaves.map(({ template, radius }) => ({
        ...template,
        amount: offsetDistance(value, radius),
      }));
      session.workerStarted = performance.now();
      const results = jobs.length ? await session.service.requestPreview(jobs, remaining()) : [];
      if (!current()) return;

      const resultMap = completeOffsetFrame(jobs, results);
      if (!resultMap) throw Error("paint-incomplete");
      const previews = session.records.map((record) => rebuildTree(record.tree, resultMap, session.paper));
      removePreviews();
      if (session.sticker) session.paper.project.deselectAll();
      for (let index = 0; index < session.records.length; index++) {
        const record = session.records[index];
        const preview = previews[index];
        record.original.selected = false;
        record.original.visible = session.keepOriginal;
        record.preview = preview;

        if (!preview) continue;
        preview.selected = true;
        preview.visible = true;
        preview.data = { ...(preview.data ?? {}), saPboExpandPreview: true };
        placeOffset(preview, record.original, session.keepOriginal, value);
      }

      session.completedFrame = { signature, resultMap, value };
      showOffsetOrigin(session);
      syncSelectionDecoration();
    } catch (error) {
      if (current()) reportPaintFailure(error, session.anchorRect);
    }
  };

  const flushPreview = async (session) => {
    if (session !== activeSession || session.rendering) return;
    try {
      while (session === activeSession && session.queued !== null) {
        const value = session.queued;
        session.queued = null;
        const signature = signatureFor(value);
        if (session.completedFrame?.signature === signature) continue;
        session.rendering = signature;
        panel.setAttribute("aria-busy", "true");
        await renderPreview(session, value, signature);
        clearTimeout(session.staleTimer);
        session.staleTimer = null;
        session.workerStarted = null;
        if (session === activeSession && session.finishSignature === signature) {
          session.finishSignature = null;
          if (session.completedFrame?.signature === signature) close(true);
        }
      }
    } finally {
      session.rendering = null;
      if (activeSession === session) panel.removeAttribute("aria-busy");
    }
  };

  const schedulePreview = (value) => {
    const session = activeSession;
    if (!session) return;
    const signature = signatureFor(value);
    if (session.finishSignature !== signature) session.finishSignature = null;
    // The current request will deliver this value. Clear any intermediate input.
    session.queued = signature === session.rendering ? null : value;
    if (session.workerStarted !== null && signature !== session.rendering && !session.staleTimer) {
      // Cheap samples can finish without throwing away a warm Worker. A stale
      // expensive sample must not make the newest value wait another full deadline.
      session.staleTimer = setTimeout(
        () => {
          session.staleTimer = null;
          if (activeSession === session && session.rendering !== signatureFor(session.value)) {
            session.service.cancelPreview();
          }
        },
        Math.max(0, STALE_RENDER_GRACE_MS - (performance.now() - session.workerStarted))
      );
    }
    if (animationFrame || session.rendering) return;
    animationFrame = requestAnimationFrame(() => {
      animationFrame = 0;
      void flushPreview(session);
    });
  };

  // Click-away closes synchronously so the next canvas or toolbar gesture sees final artwork.
  const close = (commit) => {
    const session = activeSession;
    if (!session) return;
    const frame = session.completedFrame;
    const shouldCommit = commit && hasOffset(session.value);

    activeSession = null;
    session.originGuide.remove();
    clearTimeout(session.staleTimer);
    if (session.workerStarted !== null) session.service.cancelPreview();
    panel.removeAttribute("aria-busy");
    if (animationFrame) {
      cancelAnimationFrame(animationFrame);
      animationFrame = 0;
    }
    panel.hidden = true;
    panel.remove();
    sliderInput.remove();
    sliderInput = null;

    const resultMap = shouldCommit ? frame?.resultMap : null;
    const paper = session.paper;
    const current =
      session.editor === getPaintEditorStateNode() &&
      session.editor.props.imageId === session.imageId &&
      session.sources.every((source) => source.isInserted() && source.project === paper.project);
    if (
      !current ||
      !resultMap ||
      (session.keepOriginal && ![...resultMap.values()].some((entry) => entry.result.paths.length))
    ) {
      for (const record of session.records) {
        record.preview?.remove();
        record.preview = null;
        record.original.visible = true;
      }
      if (current) {
        for (const source of session.sources) source.selected = true;
        syncSelectionDecoration();
        deferUpdateButtonStates();
      }
      return;
    }
    paper.project.deselectAll();
    for (const record of session.records) {
      record.preview?.remove();
      record.preview = null;
      const finalItem = rebuildTree(record.tree, resultMap, paper);
      record.original.selected = false;
      if (finalItem) {
        placeOffset(finalItem, record.original, session.keepOriginal, frame.value);
        finalItem.selected = true;
        finalItem.visible = true;
      }
      if (session.keepOriginal) record.original.visible = true;
      else record.original.remove();
    }

    commitPaintEdit();
  };

  // Done waits for this exact displayed amount using the in-flight preview.
  // Escape, a new amount, or a costume switch can cancel the pending commit.
  const finish = () => {
    const session = activeSession;
    if (!session) return;
    const signature = signatureFor(session.value);
    if (!hasOffset(session.value) || session.completedFrame?.signature === signature) {
      close(true);
      return;
    }
    session.finishSignature = signature;
    schedulePreview(session.value);
  };
  done.addEventListener("click", finish);

  const onPointerDown = (event) => {
    if (!activeSession) return;
    const target = event.target;
    if (panel.contains(target) || activeSession.anchor?.contains(target)) return;
    close(true);
  };

  document.addEventListener("pointerdown", onPointerDown, true);
  window.addEventListener("resize", positionPanel);
  const setAmount = (value, force = false) => {
    activeSession.value = value;
    sliderInput.value = String(clampToSlider(value, unitMode));
    displayAmount(value, force);
    schedulePreview(value);
  };

  amountInput.addEventListener("focus", () => {
    editingAmount = true;
    amountInput.select();
  });

  amountInput.addEventListener("input", () => {
    if (!activeSession) return;
    const value = parseAmount(amountInput.value);
    if (value === null) return;
    setAmount(value);
  });
  amountInput.addEventListener("blur", () => {
    if (activeSession) setAmount(parseAmount(amountInput.value) ?? activeSession.value, true);
    editingAmount = false;
  });

  amountInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      amountInput.blur();
    } else if (event.key === "Escape") {
      event.preventDefault();
      if (activeSession) displayAmount(activeSession.value, true);
      amountInput.blur();
    }
  });

  unit.addEventListener("change", () => {
    if (!activeSession || activeSession.sticker) return;
    const nextMode = unit.value;
    const nextValue = convertUnits(activeSession.value, nextMode, activeSession.referenceRadius);
    unitMode = nextMode;
    saveUnit(nextMode);
    updateSliderBounds(nextMode);
    setAmount(nextValue, true);
  });

  // Release only ends the native drag. Further drags edit the same preview session.
  const createSlider = (session) => {
    const slider = document.createElement("input");
    slider.className = "sa-pbo-expand-slider";
    slider.type = "range";
    slider.setAttribute("aria-label", msg(session.sticker ? "border-width" : "distance"));
    slider.step = "0.01";
    slider.addEventListener("input", () => {
      if (activeSession !== session) return;
      session.value = Number(slider.value);
      displayAmount(session.value);
      schedulePreview(session.value);
    });
    return slider;
  };
  // Panel keys belong to its native controls, including text editing and slider arrows.
  panel.addEventListener("keyup", (event) => event.stopPropagation());
  panel.addEventListener("keydown", (event) => {
    event.stopPropagation();
    if (event.key === "Enter" && event.target !== amountInput && event.target !== sliderInput) return;
    if (!activeSession || (event.key !== "Escape" && event.key !== "Enter")) return;
    event.preventDefault();
    if (event.key === "Enter") void finish();
    else close(false);
  });

  function open({ editor, paper, service, anchor, anchorRect, selected, keepOriginal, region, firstDeadline }) {
    const sticker = !!region;
    const artwork = captureOffsetArtwork(paper, selected, region, colour.value);
    unitMode = sticker ? "pixels" : readUnit();

    activeSession = {
      editor,
      imageId: editor.props.imageId,
      anchorRect,
      sticker,
      sources: selected,
      firstDeadline,
      queued: null,
      workerStarted: null,
      keepOnOffset: keepOriginal,
      keepOriginal: sticker || keepOriginal,
      completedFrame: null,
      originGuide: new paper.Group({
        insert: false,
        guide: true,
        locked: true,
        data: { isHelperItem: true, saOffsetOrigin: true },
      }),
      anchor,
      paper,
      service,
      value: 0,
      referenceRadius: referenceRadius(selected[0]),
      ...artwork,
    };
    keepInput.checked = keepOriginal;
    showMode(sticker);
    unit.value = unitMode;
    sliderInput = createSlider(activeSession);
    track.append(sliderInput);
    updateSliderBounds(unitMode);
    const initial = sticker ? 4 / PIXELS_PER_SLIDER_UNIT : 0;
    activeSession.value = initial;
    sliderInput.value = String(initial);
    displayAmount(initial);
    if (!panel.isConnected) document.body.appendChild(panel);
    panel.hidden = false;
    sliderInput.focus();
    schedulePreview(initial);
    positionPanel();
  }

  addon.tab.redux.addEventListener("statechanged", ({ detail: { prev, next } }) => {
    if (
      activeSession &&
      (next.scratchGui.editorTab.activeTabIndex !== 1 || prev.scratchPaint?.undo !== next.scratchPaint?.undo)
    ) {
      close(false);
    }
  });

  return {
    open,
    close,
    get anchor() {
      return activeSession?.anchor;
    },
  };
}
