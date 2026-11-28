import { closeCapturedPathData, paintedUnion, insertionAnchor } from "./painted-union.js";
import { applyStyle, cloneStyle } from "./paper-helpers.js";
import { dataToPaperItem } from "../../libraries/thirdparty/cs/paper-vector-offset-client.min.js";
import TextToPath from "./text-to-path.js";
import {
  VectorOffsetService,
  createPaperGeometryJob,
  completeOffsetFrame,
  indexVectorOffsetResults,
  operationResultToPaperItem,
} from "./vector-offset-service.js";

export function createOffsetControls({ addon, msg, deferUpdateButtonStates }) {
  const expandPopover = document.createElement("div");
  expandPopover.className = "sa-pbo-expand-popover";
  expandPopover.hidden = true;
  const expandValue = document.createElement("input");
  expandValue.className = "sa-pbo-expand-value";
  expandValue.type = "text";
  expandValue.inputMode = "decimal";
  expandValue.autocomplete = "off";
  expandValue.spellcheck = false;
  expandValue.setAttribute("aria-label", msg("amount"));
  const expandUnitToggle = document.createElement("button");
  expandUnitToggle.type = "button";
  expandUnitToggle.className = "sa-pbo-expand-unit-toggle";
  let expandSlider;
  const effect = document.createElement("select");
  effect.className = "sa-pbo-effect";
  effect.setAttribute("aria-label", msg("effect"));
  effect.add(new Option(msg("offset"), "offset"));
  effect.add(new Option(msg("sticker"), "sticker"));
  effect.addEventListener("change", async () => {
    const session = expandSession;
    if (!session) return;
    const sticker = effect.value === "sticker";
    await closeExpandPreview(false);
    await performOffset(session.anchor, false, sticker, session.sources, session.anchorRect);
  });
  const keepInput = document.createElement("input");
  keepInput.type = "checkbox";
  keepInput.className = "sa-pbo-keep-original";
  const keepLabel = document.createElement("label");
  keepLabel.append(keepInput, document.createTextNode(msg("keep-original")));
  expandPopover.append(effect, expandValue, expandUnitToggle, keepLabel);

  const placeOffset = (item, original, keep, value) => {
    if (keep && value > 0) item.insertBelow(original);
    else item.insertAbove(original);
  };

  keepInput.addEventListener("change", () => {
    const session = expandSession;
    if (!session) return;
    session.keepOriginal = keepInput.checked;
    if (!session.completedFrame) return;
    for (const record of session.records) {
      record.original.visible = session.keepOriginal;
      if (record.preview) placeOffset(record.preview, record.original, session.keepOriginal, session.completedFrame.value);
    }
    syncSelectionDecoration();
  });

  const expandStyle = document.createElement("style");
  expandStyle.textContent = `
    .sa-pbo-expand-popover {
      position: fixed;
      z-index: 100000;
      display: flex;
      align-items: center;
      gap: 0.5rem;
      flex-wrap: wrap;
      max-width: calc(100vw - 2.5rem);
      padding: 0.5rem 0.75rem;
      border: 1px solid var(--editorDarkMode-border, rgba(0, 0, 0, 0.15));
      border-radius: 0.5rem;
      background: var(--editorDarkMode-input, white);
      box-shadow: 0 4px 16px rgba(0, 0, 0, 0.18);
      color: var(--editorDarkMode-input-text, #575e75);
    }

    .sa-pbo-expand-slider {
      width: 12rem;
    }

    .sa-pbo-expand-value {
      width: 2rem;
      padding: 0.125rem 0.25rem;
      border: 1px solid var(--editorDarkMode-border, rgba(0, 0, 0, 0.15));
      border-radius: 0.35rem;
      background: var(--editorDarkMode-input, white);
      color: inherit;
      text-align: right;
      font-size: 0.75rem;
      font-variant-numeric: tabular-nums;
    }

    .sa-pbo-expand-unit-toggle {
      min-width: 2.4rem;
      padding: 0.125rem 0.4rem;
      border: 1px solid var(--editorDarkMode-border, rgba(0, 0, 0, 0.15));
      border-radius: 0.35rem;
      background: transparent;
      color: inherit;
      font-size: 0.72rem;
      font-weight: 600;
      text-transform: lowercase;
      cursor: pointer;
    }

    .sa-pbo-outline-expand-btn.sa-pbo-outline-expand-disabled {
      opacity: 0.45;
      filter: grayscale(0.35);
      pointer-events: none;
      cursor: default;
      transform: none;
      box-shadow: none;
    }
  `;
  document.head.appendChild(expandStyle);
  let expandSession = null;
  let expandRenderToken = 0;
  let expandRenderQueuedValue = null;
  let expandRenderInFlight = false;
  let expandRenderFrame = 0;
  let expandLastRenderedSignature = null;
  let vectorOffsetServicePromise = null;
  const EXPAND_ZERO_EPSILON = 0.0001;
  const EXPAND_SLOW_RENDER_MS = 40;
  const EXPAND_PIXEL_MAX = 100;
  const EXPAND_PIXEL_SLIDER_MAX = 50;
  const MAX_VECTOR_OFFSET_BATCH_JOBS = 256;
  const PREVIEW_GEOMETRY_DEADLINE_MS = 45;
  const COMMIT_GEOMETRY_DEADLINE_MS = 450;
  const EXPAND_MODE_STORAGE_KEY = "sa:pbo:expand-mode";
  let expandValueMode = "percent";
  let expandValueEditing = false;
  const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
  const sliderMin = -1;
  const sliderMax = 1;
  const getExpandScaleFactor = (value) => value <= 0 ? 1 + value : 2 ** value;
  const getExpandSizePercent = (value) => getExpandScaleFactor(value) * 100;
  const getExpandOffsetFactor = (value) => getExpandScaleFactor(value) - 1;
  const getExpandAmountFromRadius = (value, radius) => getExpandOffsetFactor(value) * radius;
  const getExpandPixelAmount = (value) => value * EXPAND_PIXEL_MAX;
  const getPixelSliderLimitInSliderUnits = () => EXPAND_PIXEL_SLIDER_MAX / EXPAND_PIXEL_MAX;
  const getExpandSliderBoundsForMode = (mode) => {
    if (mode === "pixels") {
      const limit = getPixelSliderLimitInSliderUnits();
      return { min: expandSession?.sticker ? 0 : -limit, max: limit };
    }
    return { min: sliderMin, max: sliderMax };
  };
  const clampExpandSliderValueForMode = (value, mode) => {
    const bounds = getExpandSliderBoundsForMode(mode);
    return clamp(value, bounds.min, bounds.max);
  };
  const syncExpandSliderBoundsForMode = (mode) => {
    const bounds = getExpandSliderBoundsForMode(mode);
    expandSlider.min = String(bounds.min);
    expandSlider.max = String(bounds.max);
  };
  const readExpandMode = () => {
    try {
      const mode = globalThis.localStorage?.getItem(EXPAND_MODE_STORAGE_KEY);
      return mode === "pixels" ? "pixels" : "percent";
    } catch {
      return "percent";
    }
  };
  const writeExpandMode = (mode) => {
    try {
      globalThis.localStorage?.setItem(EXPAND_MODE_STORAGE_KEY, mode);
    } catch {
      // Ignore storage failures.
    }
  };
  const trimTrailingZeros = (text) => text.replace(/\.0+$/, "").replace(/(\.\d*?)0+$/, "$1");
  const formatExpandPixelText = (value) => {
    const pxValue = Math.round(getExpandPixelAmount(value) * 100) / 100;
    return trimTrailingZeros(pxValue.toFixed(2));
  };
  const formatExpandPercentText = (value) => `${Math.round(getExpandSizePercent(value))}`;
  const updateExpandUnitToggle = () => {
    expandUnitToggle.textContent = expandValueMode === "pixels" ? "px" : "%";
    expandUnitToggle.title =
      expandValueMode === "pixels" ? msg("offset-desc") + " (px mode)" : msg("offset-desc") + " (% mode)";
  };
  const getExpandModeAmount = (value, referenceRadius = null) => {
    if (expandValueMode === "pixels") {
      return getExpandPixelAmount(value);
    }
    if (!(Number.isFinite(referenceRadius) && referenceRadius > 0)) {
      return null;
    }
    return getExpandAmountFromRadius(value, referenceRadius);
  };
  const convertSliderValueForMode = (value, nextMode, referenceRadius = null) => {
    const amount = getExpandModeAmount(value, referenceRadius);
    if (!Number.isFinite(amount)) {
      return clamp(value, sliderMin, sliderMax);
    }
    if (nextMode === "pixels") {
      return clamp(amount / EXPAND_PIXEL_MAX, sliderMin, sliderMax);
    }
    if (!(Number.isFinite(referenceRadius) && referenceRadius > 0)) {
      return clamp(value, sliderMin, sliderMax);
    }
    const scale = amount / referenceRadius + 1;
    if (!(scale > 0)) {
      return sliderMin;
    }
    return clamp((scale <= 1 ? scale - 1 : Math.log2(scale)), sliderMin, sliderMax);
  };
  const parseExpandValueInput = (inputValue) => {
    if (expandValueMode === "pixels") {
      const numeric = Number.parseFloat(inputValue.replace(/px/gi, "").trim());
      if (!Number.isFinite(numeric)) return null;
      return clamp(numeric / EXPAND_PIXEL_MAX, expandSession?.sticker ? 0 : -1, 1);
    }
    const numeric = Number.parseFloat(inputValue.replace(/%/g, "").trim());
    if (!(Number.isFinite(numeric) && numeric >= 0)) return null;
    const minPercent = getExpandSizePercent(sliderMin);
    const maxPercent = getExpandSizePercent(sliderMax);
    const clampedPercent = clamp(numeric, minPercent, maxPercent);
    return clamp((clampedPercent <= 100 ? clampedPercent / 100 - 1 : Math.log2(clampedPercent / 100)), sliderMin, sliderMax);
  };
  const getExpandPreviewSignature = (value) => expandValueMode + ":" + value;

  const getExpandReferenceRadius = (item) => {
    if (!item) return null;
    const radius = Math.min(item.bounds.width, item.bounds.height) / 2;
    return Number.isFinite(radius) && radius > 0 ? radius : null;
  };

  const hasExpandDelta = (value) => Math.abs(value) > EXPAND_ZERO_EPSILON;

  const updateExpandValue = (value, force = false) => {
    if (expandValueEditing && !force) return;
    expandValue.value = expandValueMode === "pixels" ? formatExpandPixelText(value) : formatExpandPercentText(value);
  };
  expandValueMode = readExpandMode();
  updateExpandUnitToggle();
  updateExpandValue(0);

  const positionExpandPopover = () => {
    if (!expandSession || !expandPopover.isConnected) return;
    const live = expandSession.anchor.getBoundingClientRect();
    const rect = live.width ? live : expandSession.anchorRect;
    const top = Math.max(8, Math.min(window.innerHeight - expandPopover.offsetHeight - 8, rect.bottom + 8));
    let left = rect.left;
    const maxLeft = Math.max(8, window.innerWidth - expandPopover.offsetWidth - 8);
    left = Math.max(8, Math.min(left, maxLeft));
    expandPopover.style.top = `${top}px`;
    expandPopover.style.left = `${left}px`;
  };

  const getExpandTargets = (paper, selectedItems = paper.project.selectedItems) => {
    const selectedSet = new Set(selectedItems);
    return selectedItems.filter(item => {
      if (!item.layer?.data?.isPaintingLayer || !item.visible || item.guide || item.parent instanceof paper.CompoundPath) return false;
      for (let parent = item.parent; parent; parent = parent.parent) {
        if (selectedSet.has(parent)) return false;
      }
      return item instanceof paper.Path || item instanceof paper.CompoundPath || item instanceof paper.Group ||
        item instanceof paper.Shape || item instanceof paper.PointText;
    }).sort((a, b) => a.isBelow(b) ? -1 : a.isAbove(b) ? 1 : 0);
  };

  const styleConvertedTextPath = (path, textItem) => {
    path.fillColor = textItem.fillColor ? textItem.fillColor.clone() : null;
    path.strokeColor = textItem.strokeColor ? textItem.strokeColor.clone() : null;
    path.strokeWidth = textItem.strokeWidth;
  };

  const convertShapeItemToPath = (shapeItem) => {
    if (typeof shapeItem?.toPath !== "function") return null;
    const path = shapeItem.toPath(false);
    if (!path) return null;
    applyStyle(path, cloneStyle(shapeItem));
    path.strokeJoin = shapeItem.strokeJoin;
    path.strokeCap = shapeItem.strokeCap;
    path.miterLimit = shapeItem.miterLimit;
    path.visible = true;
    return path;
  };

  const cloneColorValue = (value) => (value && typeof value.clone === "function" ? value.clone() : value);
  const hasExpandableStroke = (item) => Number(item?.strokeWidth) > 0 && !!item?.strokeColor && !item.dashArray?.length;
  const hasExpandableStrokeInItem = (item, paper) => {
    if (item instanceof paper.Group) {
      return item.children.some((child) => hasExpandableStrokeInItem(child, paper));
    }
    return hasExpandableStroke(item);
  };
  const resolveStrokeJoin = (item) => {
    const join = item?.strokeJoin?.toString().toLowerCase();
    return join === "miter" || join === "bevel" || join === "round" ? join : "round";
  };
  const resolveStrokeCap = (item) => {
    const cap = item?.strokeCap?.toString().toLowerCase();
    return cap === "round" || cap === "butt" || cap === "square" ? cap : "butt";
  };

  /**
   * Lazily create the shared Worker service. A rejected setup is forgotten so
   * a later editor mount can retry after extension or CSP state changes.
   */
  const ensureVectorOffsetService = async (paper) => {
    if (!vectorOffsetServicePromise) {
      vectorOffsetServicePromise = VectorOffsetService.create(paper);
    }
    try {
      return await vectorOffsetServicePromise;
    } catch (error) {
      vectorOffsetServicePromise = null;
      throw error;
    }
  };

  /** Terminate addon-owned Workers without affecting the injected Paper scope. */
  const disposeVectorOffsetService = () => {
    const servicePromise = vectorOffsetServicePromise;
    vectorOffsetServicePromise = null;
    if (servicePromise) {
      void servicePromise.then((service) => service.dispose()).catch(() => {});
    }
  };

  /**
   * Capture one selected Paper hierarchy as immutable Worker templates. Group
   * policy stays here in the addon; the library receives only numeric leaves.
   * Shape and text conversion is performed once when the slider opens.
   */
  const captureVectorOffsetTree = (item, paper, keyState) => {
    if (!item.visible || item.guide || item.clipMask) return { type: "preserve", source: item };
    if (item instanceof paper.Group) {
      return {
        type: "group",
        source: item,
        children: item.children.map((child) => captureVectorOffsetTree(child, paper, keyState)),
      };
    }

    let source = item;
    let detachedParent = null;
    let temporarySource = null;
    if (item instanceof paper.Shape) {
      temporarySource = convertShapeItemToPath(item);
      source = temporarySource;
      detachedParent = item.parent;
    } else if (item instanceof paper.PointText) {
      temporarySource = TextToPath.convert(item, paper);
      if (temporarySource) styleConvertedTextPath(temporarySource, item);
      source = temporarySource;
    }

    if (!(source instanceof paper.Path || source instanceof paper.CompoundPath)) {
      temporarySource?.remove();
      return { type: "preserve", source: item };
    }

    const radius = getExpandReferenceRadius(item);
    const isClosed =
      source instanceof paper.CompoundPath ? source.children.every((child) => child.closed) : source.closed;
    if (!radius || (!item.fillColor && !isClosed) || keyState.next >= MAX_VECTOR_OFFSET_BATCH_JOBS) {
      if (keyState.next >= MAX_VECTOR_OFFSET_BATCH_JOBS) keyState.limitReached = true;
      temporarySource?.remove();
      return { type: "preserve", source: item };
    }

    const key = `offset-leaf-${keyState.next++}`;
    try {
      const template = createPaperGeometryJob(
        paper,
        key,
        source,
        "offset",
        0,
        {
          join: "round",
          fit: "simple",
        },
        { detachedParent }
      );

      // Paper fills close an open contour visually. Capture that painted region
      // explicitly instead of treating it as a one-sided open parallel.
      if (item.fillColor) {
        if ("contours" in template.path) {
          for (const contour of template.path.contours) closeCapturedPathData(contour);
        } else {
          closeCapturedPathData(template.path);
          if (template.operation === "offsetContour") template.operation = "offsetPath";
        }
      }
      return { type: "offset", source: item, radius, template };
    } catch (error) {
      console.error("[paint-boolean-ops] Could not capture an offset leaf", error);
      return { type: "preserve", source: item };
    } finally {
      temporarySource?.remove();
    }
  };

  /** Collect captured numeric leaves in stable scene order. */
  const collectVectorOffsetLeaves = (tree, leaves = [], visibleOnly = false) => {
    if (visibleOnly && !tree.source.visible) return leaves;
    if (tree.type === "group") {
      for (const child of tree.children) collectVectorOffsetLeaves(child, leaves, visibleOnly);
    } else if (tree.type === "offset") {
      leaves.push(tree);
    }
    return leaves;
  };

  /** Build a bounded batch for one preview or commit sample. */
  const createVectorOffsetJobs = (trees, value, phase) => {
    const leaves = trees.flatMap((tree) => collectVectorOffsetLeaves(tree));
    if (!leaves.length) return [];
    const amountOverride = expandValueMode === "pixels" ? getExpandPixelAmount(value) : null;

    return leaves.map((leaf) => {
      const amount = amountOverride ?? getExpandAmountFromRadius(value, leaf.radius);
      return {
        ...leaf.template,
        amount,
        options: {
          ...leaf.template.options,
          tolerance: phase === "preview" ? 0.25 : 0.1,
        },
      };
    });
  };

  /** Test whether a Worker record is safe to reconstruct for this phase. */
  const isUsableVectorOffsetEntry = (entry, allowPartial) =>
    !!entry &&
    !("error" in entry) &&
    (entry.result.status === "complete" || (allowPartial && entry.result.status === "preview-partial"));

  /**
   * Rebuild the captured scene hierarchy around detached geometry results.
   * Leaf coordinates are mapped back into their original local space; leaves
   * and groups retain their matrices and complete Paper attributes.
   */
  const rebuildVectorOffsetTree = (tree, resultMap, paper) => {
    if (tree.type === "preserve") return tree.source.clone({ insert: false });
    if (tree.type === "group") {
      const group = new paper.Group({ insert: false });
      group.copyAttributes(tree.source);
      for (const childTree of tree.children) {
        const child = rebuildVectorOffsetTree(childTree, resultMap, paper);
        if (child) group.addChild(child);
      }
      if (group.children.length) return group;
      group.remove();
      return null;
    }

    const entry = resultMap.get(tree.template.key);
    if (!entry.result.paths.length) return null;
    if (tree.backing) {
      return operationResultToPaperItem(paper, entry.result, tree.source.parent, { fillColor: "white", strokeWidth: 0 });
    }
    const output = operationResultToPaperItem(paper, entry.result, tree.source);
    output.copyAttributes(tree.source);
    output.selected = false;
    output.visible = true;
    return output;
  };

  /** Emit one compact diagnostic for labelled per-leaf failures. */
  const reportVectorOffsetFailures = (results, phase) => {
    const failures = results.filter(
      (entry) => "error" in entry || !isUsableVectorOffsetEntry(entry, phase === "preview")
    );
    if (failures.length) {
      console.warn(`[paint-boolean-ops] ${phase} offset preserved ${failures.length} failed leaves`, failures);
    }
  };

  const buildStrokeSourcePath = (item, paper) => {
    if (item instanceof paper.Path || item instanceof paper.CompoundPath) {
      return item.clone({ insert: false });
    }
    if (item instanceof paper.Shape) {
      return convertShapeItemToPath(item);
    }
    if (item instanceof paper.PointText) {
      const path = TextToPath.convert(item, paper);
      if (!path) return null;
      styleConvertedTextPath(path, item);
      path.strokeJoin = item.strokeJoin;
      path.strokeCap = item.strokeCap;
      path.miterLimit = item.miterLimit;
      return path;
    }
    return null;
  };

  /** Collect stroke-bearing leaves without flattening their scene hierarchy. */
  const collectExpandableStrokeItems = (item, paper, items = []) => {
    if (item instanceof paper.Group) {
      for (const child of item.children.slice()) {
        collectExpandableStrokeItems(child, paper, items);
      }
    } else if (hasExpandableStroke(item)) {
      items.push(item);
    }
    return items;
  };

  /** Capture one stroke leaf as a detached, project-coordinate Worker job. */
  const captureStrokeExpansion = (item, paper, key) => {
    const sourcePath = buildStrokeSourcePath(item, paper);
    if (!sourcePath) return null;
    const isDetachedClone = item instanceof paper.Path || item instanceof paper.CompoundPath || item instanceof paper.Shape;
    const miterLimit = Number(item.miterLimit);

    try {
      const template = createPaperGeometryJob(
        paper,
        key,
        sourcePath,
        "stroke",
        Number(item.strokeWidth),
        {
          join: resolveStrokeJoin(item),
          cap: resolveStrokeCap(item),
          miterLimit: Number.isFinite(miterLimit) && miterLimit >= 1 ? miterLimit : 10,
          tolerance: 0.1,
          fit: "simple",
        },
        { detachedParent: isDetachedClone ? item.parent : null }
      );
      return {
        item,
        strokeColor: cloneColorValue(item.strokeColor),
        template,
      };
    } catch (error) {
      console.error("[paint-boolean-ops] Could not capture a stroke leaf", error);
      return null;
    } finally {
      sourcePath.remove();
    }
  };

  const performExpandStrokeFromOutlineDropdown = async () => {
    const paper = await addon.tab.traps.getPaper();
    const targets = getExpandTargets(paper);
    if (!targets.length) return;

    let service;
    try {
      service = await ensureVectorOffsetService(paper);
      if (addon.self.disabled) return;
    } catch (error) {
      console.error("[paint-boolean-ops] Vector offset Worker unavailable", error);
      return;
    }

    const editor = getPaintEditorStateNode();
    const imageId = editor?.props.imageId;
    const strokeItems = targets.flatMap((target) => collectExpandableStrokeItems(target, paper));
    const boundedItems = strokeItems.slice(0, MAX_VECTOR_OFFSET_BATCH_JOBS);
    if (strokeItems.length > boundedItems.length) {
      console.warn(
        `[paint-boolean-ops] Outline-to-Shape is bounded to ${MAX_VECTOR_OFFSET_BATCH_JOBS} leaves per action.`
      );
    }
    const captures = boundedItems
      .map((item, index) => captureStrokeExpansion(item, paper, `stroke-leaf-${index}`))
      .filter(Boolean);
    if (!captures.length) return;

    const deadlineMs = Math.max(0.5, COMMIT_GEOMETRY_DEADLINE_MS / captures.length);
    const jobs = captures.map((capture) => ({
      ...capture.template,
      options: { ...capture.template.options, deadlineMs },
    }));
    let results;
    try {
      results = await service.requestStrokeCommit(jobs);
    } catch (error) {
      console.error("[paint-boolean-ops] Outline-to-Shape Worker request failed", error);
      return;
    }

    const resultMap = indexVectorOffsetResults(results);
    reportVectorOffsetFailures(results, "commit");
    if (addon.self.disabled || !editor || editor !== getPaintEditorStateNode() || editor.props.imageId !== imageId ||
        captures.some(({ item }) => !item.isInserted() || item.project !== paper.project)) return;
    const createdOutlines = [];
    let changed = 0;
    for (const capture of captures) {
      const entry = resultMap.get(capture.template.key);
      if (!isUsableVectorOffsetEntry(entry, false) || !entry.result.paths.length) continue;
      const outline = operationResultToPaperItem(paper, entry.result, capture.item);
      if (!outline) continue;
      outline.copyAttributes(capture.item);
      outline.fillColor = capture.strokeColor;
      outline.strokeColor = null;
      outline.strokeWidth = 0;
      const wasSelected = capture.item.selected;
      capture.item.selected = false;
      outline.selected = wasSelected;
      outline.insertAbove(capture.item);
      if (wasSelected) createdOutlines.push(outline);
      if (capture.item.fillColor) {
        capture.item.strokeColor = null;
        capture.item.strokeWidth = 0;
      } else {
        capture.item.remove();
      }
      changed++;
    }

    if (changed) {
      triggerUpdateImage({ syncSelection: true });
      deferUpdateButtonStates(createdOutlines.length ? createdOutlines : null);
    }
  };

  let outlineExpandButton = null;
  const setOutlineExpandButtonEnabled = (enabled) => {
    if (!outlineExpandButton) return;
    outlineExpandButton.classList.toggle("sa-pbo-outline-expand-disabled", !enabled);
    outlineExpandButton.setAttribute("aria-disabled", enabled ? "false" : "true");
  };

  // The captured contours are already in project coordinates. Draw them on Scratch’s
  // guide layer, which the editor excludes from costume SVGs and undo snapshots.
  const showOffsetOrigin = (session, resultMap) => {
    const { paper, originGuide } = session;
    const layer = paper.project.layers.find((item) => item.data.isGuideLayer);
    if (!layer) return;
    for (const leaf of session.guideLeaves) {
      const { key, path } = leaf.template;
      const show = isUsableVectorOffsetEntry(resultMap.get(key), true);
      let mark = originGuide.children[key];
      if (!mark && show) {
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
        mark = new paper.Group({ insert: false, name: key, children: [halo, outline] });
        originGuide.addChild(mark);
      }
      if (mark) mark.visible = show;
    }
    if (!originGuide.parent && originGuide.children.length) layer.addChild(originGuide);
    originGuide.visible = true;
  };

  const removeExpandPreviewItems = () => {
    if (!expandSession) return;
    for (const record of expandSession.records) {
      record.preview?.remove();
      record.preview = null;
    }
  };

  /**
   * Render one latest-value sample in the numeric Worker. The previous preview
   * remains visible until every leaf in the new frame has finished.
   */
  const renderExpandPreview = async (value) => {
    const session = expandSession;
    if (!session) return;
    const previewSignature = getExpandPreviewSignature(value);
    const token = ++expandRenderToken;
    const startTime = performance.now();

    if (!hasExpandDelta(value)) {
      session.completedFrame = null;
      session.previewFailed = false;
      session.originGuide.visible = false;
      removeExpandPreviewItems();
      for (const record of session.records) {
        record.original.visible = true;
        record.previewMode = null;
        record.previewCollapsed = false;
      }
      for (const source of session.sources) source.selected = true;
      syncSelectionDecoration();
      expandLastRenderedSignature = previewSignature;
      return;
    }

    const previewValue = value;
    const trees = session.records.map((record) => record.tree);
    const jobs = createVectorOffsetJobs(trees, previewValue, "preview");
    try {
      // The Worker debits one deadline across the batch. Expensive contours can
      // use the time that simple or already-collapsed siblings do not need.
      const results = jobs.length ? await session.service.requestPreview(jobs, PREVIEW_GEOMETRY_DEADLINE_MS) : [];
      if (!expandSession || expandSession !== session || token !== expandRenderToken) return;

      const resultMap = completeOffsetFrame(jobs, results, "preview");
      session.previewFailed = !resultMap;
      if (!resultMap) return;
      const previews = session.records.map((record) =>
        rebuildVectorOffsetTree(record.tree, resultMap, session.paper)
      );
      if (!expandSession || expandSession !== session || token !== expandRenderToken) {
        for (const preview of previews) preview?.remove();
        return;
      }

      removeExpandPreviewItems();
      if (session.sticker) session.paper.project.deselectAll();
      for (let index = 0; index < session.records.length; index++) {
        const record = session.records[index];
        const preview = previews[index];
        record.original.selected = false;
        record.original.visible = session.keepOriginal;
        record.preview = preview;
        record.previewCollapsed = !preview;
        record.previewMode = "worker";
        if (!preview) continue;
        preview.selected = true;
        preview.visible = true;
        preview.data = { ...(preview.data ?? {}), saPboExpandPreview: true };
        placeOffset(preview, record.original, session.keepOriginal, value);
      }

      session.completedFrame = { signature: previewSignature, resultMap, value };
      showOffsetOrigin(session, resultMap);
      syncSelectionDecoration();
      expandLastRenderedSignature = previewSignature;
      const elapsed = performance.now() - startTime;
      if (elapsed >= EXPAND_SLOW_RENDER_MS) {
        console.warn("[paint-boolean-ops] Slow Worker expand preview render", {
          value,
          previewValue,
          elapsedMs: Math.round(elapsed),
          jobs: jobs.length,
        });
      }
    } catch (error) {
      if (!expandSession || expandSession !== session || token !== expandRenderToken) return;
      if (error?.name === "OffsetCancelledError") return;
      session.previewFailed = true;
      console.error("[paint-boolean-ops] Worker expand preview failed; retaining the previous frame", error);
    }
  };

  const flushExpandPreview = async () => {
    if (!expandSession || expandRenderInFlight) return;
    expandRenderInFlight = true;
    try {
      while (expandSession && expandRenderQueuedValue !== null) {
        const nextValue = expandRenderQueuedValue;
        expandRenderQueuedValue = null;
        const nextSignature = getExpandPreviewSignature(nextValue);
        if (expandLastRenderedSignature !== null && nextSignature === expandLastRenderedSignature) {
          continue;
        }
        await renderExpandPreview(nextValue);
      }
    } finally {
      expandRenderInFlight = false;
      if (expandSession && expandRenderQueuedValue !== null) {
        scheduleExpandPreview(expandRenderQueuedValue);
      }
    }
  };

  const scheduleExpandPreview = (value) => {
    expandRenderQueuedValue = value;
    if (expandRenderFrame) return;
    expandRenderFrame = requestAnimationFrame(() => {
      expandRenderFrame = 0;
      void flushExpandPreview();
    });
  };

  /** Commit or cancel a Worker-backed preview as one Scratch undo update. */
  const closeExpandPreview = async (commit = true, { useDisplayedFrame = false } = {}) => {
    const session = expandSession;
    if (!session) return;
    const shouldCommit = commit && hasExpandDelta(session.value);
    const displayed = session.completedFrame;
    const committedSelection = [];

    expandSession = null;
    session.originGuide.remove();
    expandRenderToken++;
    expandRenderQueuedValue = null;
    expandLastRenderedSignature = null;
    if (expandRenderFrame) {
      cancelAnimationFrame(expandRenderFrame);
      expandRenderFrame = 0;
    }
    expandPopover.hidden = true;
    expandPopover.remove();
    expandSlider.remove();
    expandSlider = null;

    let committedValue = displayed?.value;
    let resultMap = shouldCommit ? displayed?.resultMap : null;
    const useDisplayed = useDisplayedFrame
      ? displayed || session.previewFailed
      : displayed?.signature === getExpandPreviewSignature(session.value);
    if (shouldCommit && !useDisplayed) {
      // A track click can be released before its first preview. Explicit numeric
      // entry can also request a value we have not drawn yet. Try it once.
      const jobs = createVectorOffsetJobs(session.records.map(record => record.tree), session.value, "commit");
      try {
        if (jobs.length) {
          const results = await session.service.requestCommit(jobs, COMMIT_GEOMETRY_DEADLINE_MS);
          const requested = completeOffsetFrame(jobs, results, "commit");
          if (requested) {
            resultMap = requested;
            committedValue = session.value;
          }
        }
      } catch (error) {
        console.warn("[paint-boolean-ops] Final offset failed; keeping the displayed shape", error);
      }
    }
    if (!resultMap || (session.keepOriginal && ![...resultMap.values()].some(entry => entry.result.paths.length))) {
      for (const record of session.records) {
        record.preview?.remove();
        record.preview = null;
        record.original.visible = true;
      }
      for (const source of session.sources) source.selected = true;
      syncSelectionDecoration();
      deferUpdateButtonStates();
      return;
    }

    const paper = session.paper;
    if (addon.self.disabled || !session.editor || session.editor !== getPaintEditorStateNode() ||
        session.editor.props.imageId !== session.imageId ||
        session.sources.some(source => !source.isInserted() || source.project !== paper.project)) {
      for (const record of session.records) {
        record.preview?.remove();
        record.original.visible = true;
      }
      return;
    }
    paper.project.deselectAll();
    for (const record of session.records) {
      record.preview?.remove();
      record.preview = null;
      const finalItem = rebuildVectorOffsetTree(record.tree, resultMap, paper);
      record.original.selected = false;
      if (finalItem) {
        placeOffset(finalItem, record.original, session.keepOriginal, committedValue);
        finalItem.selected = true;
        finalItem.visible = true;
        committedSelection.push(finalItem);
      }
      if (session.keepOriginal) record.original.visible = true;
      else record.original.remove();
    }

    triggerUpdateImage({ syncSelection: true });
    deferUpdateButtonStates(committedSelection);
  };

  const handleExpandPointerDown = (event) => {
    if (!expandSession) return;
    const target = event.target;
    if (expandPopover.contains(target) || expandSession.anchor?.contains(target)) return;
    const withinEditor = target.closest?.("[class*='paint-editor_editor-container_']");
    void closeExpandPreview(!!withinEditor);
  };

  document.addEventListener("pointerdown", handleExpandPointerDown, true);
  window.addEventListener("resize", positionExpandPopover);
  const commitExpandValueInput = () => {
    const parsedValue = parseExpandValueInput(expandValue.value);
    const currentValue = expandSession ? expandSession.value : Number(expandSlider.value);
    const nextValue = parsedValue === null ? currentValue : parsedValue;

    expandSlider.value = String(clampExpandSliderValueForMode(nextValue, expandValueMode));
    if (expandSession) {
      expandSession.value = nextValue;
    }
    updateExpandValue(nextValue, true);
    if (expandSession) {
      scheduleExpandPreview(nextValue);
    }
  };

  expandValue.addEventListener("focus", () => {
    expandValueEditing = true;
    expandValue.select();
  });

  expandValue.addEventListener("blur", () => {
    commitExpandValueInput();
    expandValueEditing = false;
  });

  expandValue.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      expandValue.blur();
    } else if (event.key === "Escape") {
      event.preventDefault();
      const currentValue = expandSession ? expandSession.value : Number(expandSlider.value);
      updateExpandValue(currentValue, true);
      expandValue.blur();
    }
  });

  expandUnitToggle.addEventListener("click", () => {
    const currentValue = expandSession ? expandSession.value : Number(expandSlider.value);
    const referenceRadius = expandSession?.referenceRadius ?? null;
    const nextMode = expandValueMode === "pixels" ? "percent" : "pixels";
    const nextValue = convertSliderValueForMode(currentValue, nextMode, referenceRadius);

    expandValueMode = nextMode;
    writeExpandMode(nextMode);
    syncExpandSliderBoundsForMode(nextMode);
    updateExpandUnitToggle();

    expandSlider.value = String(clampExpandSliderValueForMode(nextValue, nextMode));
    if (expandSession) {
      expandSession.value = nextValue;
    }
    updateExpandValue(nextValue, true);
    if (expandSession) {
      scheduleExpandPreview(nextValue);
    }
  });

  // Removing a range during pointerup can leave its native thumb dragging in Chromium.
  // Give each popup its own range so a previous drag cannot resume on hover.
  const createExpandSlider = (session) => {
    const slider = document.createElement("input");
    slider.className = "sa-pbo-expand-slider";
    slider.type = "range";
    slider.setAttribute("aria-label", msg(session.sticker ? "border-width" : "offset"));
    slider.step = "0.01";
    let dragPointerId = null;
    slider.addEventListener("pointerdown", (event) => {
      if (event.isPrimary && event.button === 0) dragPointerId = event.pointerId;
    });
    slider.addEventListener("input", () => {
      if (expandSession !== session) return;
      session.value = Number(slider.value);
      updateExpandValue(session.value);
      scheduleExpandPreview(session.value);
    });
    const finishDrag = (event) => {
      if (expandSession !== session || event.pointerId !== dragPointerId) return;
      dragPointerId = null;
      void closeExpandPreview(event.type === "pointerup", { useDisplayedFrame: true });
    };
    slider.addEventListener("pointerup", finishDrag);
    slider.addEventListener("pointercancel", finishDrag);
    return slider;
  };
  // Scratch Paint records an arrow-key nudge on keyup, even for a focused input.
  const keepOffsetArrowsInPopup = (event) => {
    if (event.key.startsWith("Arrow")) event.stopPropagation();
  };
  expandPopover.addEventListener("keydown", keepOffsetArrowsInPopup);
  expandPopover.addEventListener("keyup", keepOffsetArrowsInPopup);
  expandPopover.addEventListener("keydown", (event) => {
    if (event.target === effect && event.key === "Enter") return;
    if (!expandSession || (event.key !== "Escape" && event.key !== "Enter")) return;
    event.preventDefault();
    event.stopPropagation();
    void closeExpandPreview(event.key === "Enter");
  });
  const injectOutlineExpandButton = (swatchRow) => {
    if (swatchRow.querySelector(".sa-pbo-outline-expand-btn")) return;

    const swatchGroups = swatchRow.querySelectorAll('div[class*="color-picker_swatches_"]');
    if (swatchGroups.length < 2) return;

    const sampleButton = swatchRow.querySelector('div[class*="color-picker_clickable_"]');
    const sampleIcon = swatchRow.querySelector('img[class*="color-picker_swatch-icon_"]');
    const sampleGroup = swatchGroups[0];
    if (!sampleButton || !sampleIcon || !sampleGroup) return;

    const slot = document.createElement("div");
    slot.className = `${sampleGroup.className} sa-pbo-outline-expand-slot`;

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
    swatchGroups[0].insertAdjacentElement("afterend", slot);
    outlineExpandButton = button;

    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (addon.self.disabled) return;
      if (button.classList.contains("sa-pbo-outline-expand-disabled")) return;
      void performExpandStrokeFromOutlineDropdown();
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
      injectOutlineExpandButton(swatchRow);
    }
  };

  // ── Outline Expand Preview ───────────────────────────────────────────────
  // Opens a temporary slider-driven preview. The current preview is committed
  // once when the slider closes; slider value 0 restores the originals.
  let opening = 0;
  // Opening a silhouette can span several Worker replies. A new gesture or
  // Escape takes precedence even when the selection itself stays the same.
  document.addEventListener("pointerdown", () => { opening++; }, true);
  document.addEventListener("keydown", event => {
    if (event.key === "Escape") opening++;
  }, true);
  const notice = document.createElement("div");
  notice.className = "sa-pbo-expand-popover";
  notice.setAttribute("role", "status");
  let noticeTimer;
  function reportPaintFailure(error, rect) {
    console.warn("[paint-boolean-ops] Painted union", error);
    notice.textContent = msg(error.message === "unsupported-paint" ? "paint-unsupported" : "paint-incomplete");
    notice.style.left = Math.max(8, Math.min(rect.left, window.innerWidth - 300)) + "px";
    notice.style.top = rect.bottom + 8 + "px";
    notice.style.maxWidth = "260px";
    document.body.appendChild(notice);
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => notice.remove(), 4200);
  }

  // A late preparation must never apply to a different costume or selection.
  function selectionIsCurrent(editor, imageId, paper, selected, undo, token) {
    if (addon.self.disabled || opening !== token || addon.tab.redux.state.scratchGui.editorTab.activeTabIndex !== 1 ||
        editor !== getPaintEditorStateNode() ||
        editor.props.imageId !== imageId || addon.tab.redux.state.scratchPaint.undo !== undo) return false;
    const current = getExpandTargets(paper);
    return current.length === selected.length && selected.every((item, i) => current[i] === item && item.isInserted());
  }

  const performPaintedUnite = async (anchor) => {
    const rect = anchor.getBoundingClientRect();
    const token = ++opening;
    const paper = await addon.tab.traps.getPaper();
    const selected = getExpandTargets(paper);
    const editor = getPaintEditorStateNode();
    if (!editor || !selected.length) return;
    const imageId = editor.props.imageId, undo = addon.tab.redux.state.scratchPaint.undo;
    try {
      const service = await ensureVectorOffsetService(paper);
      const region = await paintedUnion(paper, selected, service, true);
      if (!selectionIsCurrent(editor, imageId, paper, selected, undo, token)) return;
      const base = insertionAnchor(selected);
      const result = operationResultToPaperItem(paper, { status: "complete", paths: region.path.contours }, base.parent,
        { fillColor: region.color, strokeWidth: 0 });
      result.insertBelow(base);
      paper.project.deselectAll();
      for (const item of selected) item.remove();
      result.selected = true;
      triggerUpdateImage({ syncSelection: true });
      deferUpdateButtonStates();
    } catch (error) {
      if (selectionIsCurrent(editor, imageId, paper, selected, undo, token)) reportPaintFailure(error, rect);
    }
  };

  const performOffset = async (anchor, keepOriginal = false, sticker = false, sources, anchorRect = anchor.getBoundingClientRect()) => {
    const token = ++opening;
    notice.remove();
    const paper = await addon.tab.traps.getPaper();
    if (expandSession) {
      const wasSameAnchor = expandSession.anchor === anchor;
      await closeExpandPreview(true);
      if (wasSameAnchor) return;
    }
    const selected = sources ?? getExpandTargets(paper);
    const editor = getPaintEditorStateNode();
    if (!editor || !selected.length) return;
    const imageId = editor.props.imageId, undo = addon.tab.redux.state.scratchPaint.undo;
    let service, region;
    try {
      service = await ensureVectorOffsetService(paper);
      if (sticker) region = await paintedUnion(paper, selected, service, false);
    } catch (error) {
      if (selectionIsCurrent(editor, imageId, paper, selected, undo, token)) reportPaintFailure(error, anchorRect);
      return;
    }
    if (!selectionIsCurrent(editor, imageId, paper, selected, undo, token)) return;
    const keyState = { next: 0, limitReached: false };
    const base = sticker ? insertionAnchor(selected) : null;
    const backing = sticker && { type: "offset", backing: true, source: base, template: {
      key: "sticker", operation: "offsetCompoundPath", path: region.path, options: { join: "round", fit: "simple" },
    } };
    expandValueMode = sticker ? "pixels" : readExpandMode();
    keepOriginal ||= sticker;
    expandSession = {
      editor,
      imageId,
      anchorRect,
      sticker,
      sources: selected,
      keepOriginal,
      completedFrame: null,
      previewFailed: false,
      originGuide: new paper.Group({
        insert: false, guide: true, locked: true,
        data: { isHelperItem: true, saOffsetOrigin: true },
      }),
      anchor,
      paper,
      service,
      value: 0,
      referenceRadius: getExpandReferenceRadius(selected[0]),
      records: sticker ? [{ original: base, tree: backing, preview: null }] : selected.map((original) => ({
        original,
        tree: captureVectorOffsetTree(original, paper, keyState),
        preview: null,
        previewCollapsed: false,
        previewMode: null,
      })),
    };
    // Capture visibility before previewing temporarily hides each selected original.
    expandSession.guideLeaves = expandSession.records.flatMap(({ tree }) => collectVectorOffsetLeaves(tree, [], true));
    if (keyState.limitReached) {
      console.warn(
        `[paint-boolean-ops] Offset preview is bounded to ${MAX_VECTOR_OFFSET_BATCH_JOBS} numeric leaves; ` +
          "additional leaves are preserved unchanged."
      );
    }

    keepInput.checked = keepOriginal;
    keepLabel.hidden = sticker;
    effect.value = sticker ? "sticker" : "offset";
    expandUnitToggle.disabled = sticker;
    updateExpandUnitToggle();
    expandSlider = createExpandSlider(expandSession);
    effect.after(expandSlider);
    syncExpandSliderBoundsForMode(expandValueMode);
    const initial = sticker ? 4 / EXPAND_PIXEL_MAX : 0;
    expandSession.value = initial;
    expandSlider.value = String(initial);
    updateExpandValue(initial);
    if (!expandPopover.isConnected) document.body.appendChild(expandPopover);
    expandPopover.hidden = false;
    expandSlider.focus();
    positionExpandPopover();
    await renderExpandPreview(initial);
    positionExpandPopover();
  };

  const getPaintEditorStateNode = () => {
    const canvasContainer = document.querySelector("[class*='paint-editor_canvas-container_']");
    if (!canvasContainer) return null;
    let fiber = canvasContainer[addon.tab.traps.getInternalKey(canvasContainer)];
    while (fiber && typeof fiber.stateNode?.handleUpdateImage !== "function") {
      fiber = fiber.return;
    }
    return fiber?.stateNode ?? null;
  };

  // Sync selected-items Redux state from current paper selection so the
  // selection decoration UI redraws, without committing an undo snapshot.
  const syncSelectionDecoration = () => {
    const stateNode = getPaintEditorStateNode();
    if (typeof stateNode?.props?.setSelectedItems === "function") {
      stateNode.props.setSelectedItems(stateNode?.props?.format);
    }
  };

  // ── Trigger scratch-paint undo snapshot ───────────────────────────────────
  // Calls handleUpdateImage(), which commits the current paper.js canvas
  // state to Redux and records an undo entry.
  const triggerUpdateImage = ({ syncSelection = false } = {}) => {
    const stateNode = getPaintEditorStateNode();
    if (typeof stateNode?.handleUpdateImage === "function") {
      stateNode.handleUpdateImage();
      if (syncSelection) {
        syncSelectionDecoration();
      }
    }
  };


  addon.self.addEventListener("disabled", () => {
    void closeExpandPreview(false);
    opening++;
    notice.remove();
    disposeVectorOffsetService();
  });
  outlineDropdownLoop();
  return { performOffset, performPaintedUnite, getExpandTargets, setOutlineExpandButtonEnabled, hasExpandableStrokeInItem };
}
