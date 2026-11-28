import { createOffsetControls } from "./offset-controls.js";
import { createPunchThrough } from "./punch-through.js";
import { applyHotfixes } from "./hotfixes.js";
import { createPaintToolbarController } from "./toolbar-controller.js";
import { cleanResult, getLeafPaths, getPaintingSelected, getTopLevelSelected } from "./paper-helpers.js";
import { clipItem, divideItems, moveFromProject, operationBudget, pathInSpace, replaceItems, unionRegions } from "./boolean-operations.js";

export default async function ({ addon, msg }) {
  // Redux must be initialized before waitForElement can use reduxCondition.
  addon.tab.redux.initialize();

  // Mangled disabled-state class, populated after first DOM injection.
  let modDisabledClass = "";
  // Dashed-border separator class, populated after first DOM injection.
  let dashedBorderClass = "";

  // ── "Shaping" section: inline on wide toolbar, collapsed dropdown on narrow ──
  const shapingSection = document.createElement("div");
  shapingSection.className = "sa-shaping-section";
  shapingSection.setAttribute("dir", "");
  addon.tab.displayNoneWhileDisabled(shapingSection);

  // Builds one inline toolbar button (icon + label) for a shaping operation.
  const makeItem = (iconFile, label, title, op) => {
    const btn = document.createElement("span");
    btn.className = "sa-shaping-item";
    btn.setAttribute("role", "button");
    btn.title = title;
    btn.dataset.saOp = op;
    const img = document.createElement("img");
    img.className = "sa-shaping-item-icon";
    img.draggable = false;
    img.src = `${addon.self.dir}/icons/${iconFile}`;
    const lbl = document.createElement("span");
    lbl.className = "sa-shaping-item-label";
    lbl.textContent = label;
    btn.appendChild(img);
    btn.appendChild(lbl);
    return btn;
  };

  const uniteBtn = makeItem("unite.svg", msg("unite"), msg("unite-desc"), "unite");
  const subtractBtn = makeItem("subtract.svg", msg("subtract"), msg("subtract-alt"), "subtract");
  const intersectBtn = makeItem("intersect.svg", msg("intersect"), msg("intersect-alt"), "intersect");
  const compoundBtn = makeItem("combine.svg", msg("combine"), msg("combine-desc"), "combine");
  // Each group gets native input-group classes (flex layout, inter-group spacing) once
  // known. A dashed-border separator goes on a group div, never on a button directly -
  // that class assumes a group-div's box model and strips borders/padding meant for
  // separators when applied to a button (e.g. under the compact-editor addon).
  const makeGroup = (...items) => {
    const group = document.createElement("div");
    group.append(...items);
    return group;
  };
  const booleanOpsGroup = makeGroup(uniteBtn, subtractBtn, intersectBtn);
  const compoundGroup = makeGroup(compoundBtn);
  const offsetBtn = makeItem("offset.svg", msg("offset"), msg("offset-desc"), "offset");
  const offsetGroup = makeGroup(offsetBtn);
  shapingSection.append(booleanOpsGroup, compoundGroup, offsetGroup);

  // ── Click handler ─────────────────────────────────────────────────────
  // Routes clicks on any [data-sa-op] element to the correct operation.
  const handleClick = async (e) => {
    if (addon.self.disabled) return;
    const btn = e.target.closest("[data-sa-op]");
    if (!btn) return;
    const op = btn.dataset.saOp;
    if (op === "unite" && (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey) {
      void offsetControls.performPaintedUnite(btn);
      return;
    }
    if (modDisabledClass && btn.classList.contains(modDisabledClass)) return;
    if (btn.getAttribute("aria-disabled") === "true") return;
    const rect = btn.getBoundingClientRect();
    try {
      if (op === "offset") return await offsetControls.performOffset(btn, e.altKey);
      const paper = await addon.tab.traps.getPaper();
      let changed;
      if (op === "combine") changed = performCombine(paper);
      else if (op === "release") changed = performRelease(paper);
      else if (op === "unite") changed = performUnite(paper, e.altKey);
      else if (op === "intersect" && e.altKey) changed = performDivide(paper);
      else changed = await performCut(paper, op, e.shiftKey, e.altKey);
      if (changed) {
        triggerUpdateImage();
        deferUpdateButtonStates();
      }
    } catch (error) {
      offsetControls.reportPaintFailure(error, rect);
    }
  };
  shapingSection.addEventListener("click", handleClick);

  // ── More-popover item factory ──────────────────────────────────────────
  // Builds a button matching the native More popover item structure.
  // Disabled-state classes are copied from native items when the popover opens.
  let moreItemDisabledClasses = [];

  const makeMoreItem = (iconFile, label, op) => {
    const btn = document.createElement("span");
    btn.dataset.saOp = op;
    addon.tab.displayNoneWhileDisabled(btn);
    const img = document.createElement("img");
    img.draggable = false;
    img.src = `${addon.self.dir}/icons/${iconFile}`;
    const lbl = document.createElement("span");
    lbl.textContent = label;
    btn.appendChild(img);
    btn.appendChild(lbl);
    btn.addEventListener("click", handleClick);
    return btn;
  };

  const moreUniteBtn = makeMoreItem("unite.svg", msg("unite"), "unite");
  moreUniteBtn.title = msg("unite-desc");
  const moreSubtractBtn = makeMoreItem("subtract.svg", msg("subtract"), "subtract");
  moreSubtractBtn.title = msg("subtract-alt");
  const moreIntersectBtn = makeMoreItem("intersect.svg", msg("intersect"), "intersect");
  moreIntersectBtn.title = msg("intersect-alt");
  const moreCompoundBtn = makeMoreItem("combine.svg", msg("combine"), "combine");
  const moreOffsetBtn = makeMoreItem("offset.svg", msg("offset"), "offset");
  moreOffsetBtn.title = msg("offset-desc");
  const allMoreItems = [moreUniteBtn, moreSubtractBtn, moreIntersectBtn, moreCompoundBtn, moreOffsetBtn];

  // ── Enable/disable buttons based on current paper.js selection ─────────
  // Runs fn after React's next two paint frames. This is necessary because
  // triggerUpdateImage() round-trips through Redux, resetting paper.js
  // selectedItems — callers must read selection only after that settles.
  const afterReduxRoundTrip = (fn) => requestAnimationFrame(() => requestAnimationFrame(fn));

  // Schedules updateButtonStates once the round-trip above has settled.
  const deferUpdateButtonStates = () => afterReduxRoundTrip(updateButtonStates);
  const punch = createPunchThrough(addon, deferUpdateButtonStates);
  let punchButton = null;
  let draggingArtwork = false;
  const showPunch = (button, shift = false) => {
    punchButton = button;
    punch.highlight(button, shift);
  };
  for (const button of [subtractBtn, moreSubtractBtn]) {
    button.setAttribute("role", "button");
    button.addEventListener("pointerenter", e => showPunch(button, e.shiftKey));
    button.addEventListener("pointerleave", () => showPunch(document.activeElement === button ? button : null));
    button.addEventListener("focus", () => showPunch(button));
    button.addEventListener("blur", () => showPunch(null));
    button.addEventListener("keydown", e => {
      if (e.key !== "Enter" && e.key !== " ") return;
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) button.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: e.shiftKey, altKey: e.altKey }));
    });
  }

  let paintModifier = false;
  let divideModifier = false;
  const updateModifier = (event) => {
    if (punchButton) showPunch(event.key === "Escape" || event.type === "blur" ? null : punchButton, !!event.shiftKey);
    const next = !!(event.ctrlKey || event.metaKey);
    if (next === paintModifier && !!event.altKey === divideModifier) return;
    divideModifier = !!event.altKey;
    paintModifier = next;
    deferUpdateButtonStates();
  };
  document.addEventListener("keydown", updateModifier);
  document.addEventListener("keyup", updateModifier);
  window.addEventListener("blur", updateModifier);
  window.addEventListener("resize", () => showPunch(null));
  const offsetControls = createOffsetControls({ addon, msg, deferUpdateButtonStates });

  // Reads the current paper.js selection and enables or disables each button
  // accordingly. Also morphs the Combine/Release and Open/Close buttons.
  const updateButtonStates = async () => {
    if (!modDisabledClass) {
      const anyDisabled = document.querySelector("[class*='button_mod-disabled_']");
      if (anyDisabled) {
        modDisabledClass = [...anyDisabled.classList].find((c) => c.includes("mod-disabled")) ?? "";
        for (const btn of shapingSection.querySelectorAll("[data-sa-op]")) {
          btn.classList.add(modDisabledClass);
        }
      }
    }
    const paper = await addon.tab.traps.getPaper();
    if (!paper?.project || addon.self.disabled || addon.tab.redux.state.scratchGui.editorTab.activeTabIndex !== 1) {
      punch.reset();
      return;
    }
    const sel = getTopLevelSelected(paper);
    const textCount = sel.filter(item => item instanceof paper.PointText).length;
    const offsetTargets = offsetControls.getExpandTargets(paper);
    const canOutlineStroke = offsetTargets.some((item) => offsetControls.hasExpandableStrokeInItem(item, paper));
    offsetControls.setOutlineExpandButtonEnabled(canOutlineStroke);
    const hasMultiple = sel.length >= 2;
    const hasCompound = sel.some((item) => item instanceof paper.CompoundPath);
    const hasPaths = sel.some((item) => item instanceof paper.Path);
    const totalCount = sel.length;
    const single = totalCount === 1 && !draggingArtwork && !sel[0].data.saPboExpandPreview &&
      !document.querySelector(".sa-pbo-expand-popover:not([hidden])") ? sel[0] : null;
    const canPunch = punch.refresh(paper, single);
    for (const button of [subtractBtn, moreSubtractBtn]) {
      const available = hasMultiple || canPunch;
      button.tabIndex = available ? 0 : -1;
      button.setAttribute("aria-disabled", String(!available));
    }
    const effectiveLeafCount = getPaintingSelected(paper).length;
    const enabled = (op) => {
      if (op === "unite" && paintModifier) return offsetTargets.length > 0;
      if (op === "unite") return textCount >= 1 || effectiveLeafCount >= 2;
      if (op === "subtract") return hasMultiple || canPunch;
      if (op === "intersect" && divideModifier) return effectiveLeafCount >= 2;
      if (op === "offset") return offsetTargets.length > 0;
      if (op === "combine" || op === "release") return totalCount >= 2 || hasCompound;
      return totalCount >= 2;
    };
    if (modDisabledClass) {
      for (const btn of shapingSection.querySelectorAll("[data-sa-op]")) {
        btn.classList.toggle(modDisabledClass, !enabled(btn.dataset.saOp));
      }
    }
    for (const btn of allMoreItems) {
      for (const cls of new Set([...moreItemDisabledClasses, modDisabledClass].filter(Boolean))) {
        btn.classList.toggle(cls, !enabled(btn.dataset.saOp));
      }
    }
    // Compound button morphs: combine ↔ release based on selection.
    const compoundOp = hasMultiple ? "combine" : hasCompound ? "release" : "combine";
    compoundBtn.dataset.saOp = compoundOp;
    compoundBtn.title = msg(`${compoundOp}-desc`);
    compoundBtn.querySelector(".sa-shaping-item-icon").src = `${addon.self.dir}/icons/${compoundOp}.svg`;
    compoundBtn.querySelector(".sa-shaping-item-label").textContent = msg(compoundOp);
    moreCompoundBtn.dataset.saOp = compoundOp;
    moreCompoundBtn.querySelector("img").src = `${addon.self.dir}/icons/${compoundOp}.svg`;
    moreCompoundBtn.querySelector("span").textContent = msg(compoundOp);
    // Open/Close button morphs: "Open Shape" when selection is closed, "Close Shape" when open.
    const paths = sel.filter((item) => item instanceof paper.Path);
    const allOpen = paths.length > 0 && paths.every((p) => !p.closed);
    const openCloseLabel = allOpen ? msg("close-shape") : msg("open-shape");
    const openCloseDesc = allOpen ? msg("close-shape-desc") : msg("open-shape-desc");
    // Update the mode-tools context bar button if it exists.
    if (modeToolsOCLbl) modeToolsOCLbl.textContent = openCloseLabel;
    if (modeToolsOCBtn) {
      modeToolsOCBtn.title = openCloseDesc;
      if (modDisabledClass) modeToolsOCBtn.classList.toggle(modDisabledClass, !hasPaths);
    }
    if (modDisabledClass) compoundBtn.classList.toggle(modDisabledClass, !(totalCount >= 2 || hasCompound));
  };

  const performCut = async (paper, op, shift, keep) => {
    const roots = getTopLevelSelected(paper);
    if (roots.length === 1 && op === "subtract") {
      return punch.commit(paper, roots[0], shift, keep);
    }
    if (roots.length < 2) return false;
    const prepare = operationBudget(roots);
    const frontCuts = op === "subtract" && !shift;
    const targets = frontCuts ? roots.slice(0, -1) : roots.slice(0, 1);
    const cutters = frontCuts ? roots.slice(-1) : roots.slice(1);
    const regions = [];
    const painted = [];
    for (const cutter of cutters) {
      const leaves = getLeafPaths(cutter, paper);
      if (op === "intersect") {
        // One group is a single clip mask; each additional selected root clips again.
        regions.push(unionRegions(leaves.map(leaf => pathInSpace(leaf, paper)), prepare));
      } else {
        for (const leaf of leaves) {
          if (leaf.hasStroke()) painted.push(leaf);
          else regions.push(pathInSpace(leaf, paper));
        }
      }
    }
    if (painted.length) {
      const region = await offsetControls.preparePaintedCutter(paper, painted);
      if (!region) return false;
      regions.push(region);
    }
    if (!regions.length) return false;
    const check = operationBudget([...targets, ...regions]);
    const outputs = new Map();
    for (const target of targets) {
      const result = clipItem(target, regions, op, paper, check);
      outputs.set(target, result ? [result] : []);
    }
    for (const cutter of cutters) if (!keep) outputs.set(cutter, []);
    replaceItems(outputs, keep ? cutters : [], frontCuts || !keep);
    return true;
  };

  const performUnite = (paper, keep) => {
    const items = getPaintingSelected(paper);
    if (!items.length || (items.length === 1 && !(items[0] instanceof paper.PointText))) return false;
    const bottom = items[0];
    const check = operationBudget(items);
    const result = cleanResult(unionRegions(items.map(item => pathInSpace(item, paper)), check));
    const outputs = new Map(items.map(item => [item, []]));
    if (keep && items.length > 1) outputs.delete(items.at(-1));
    if (result) {
      result.copyAttributes(bottom, true);
      outputs.set(bottom, [moveFromProject(result, bottom.parent)]);
    }
    replaceItems(outputs);
    return true;
  };

  const performDivide = (paper) => {
    const items = getPaintingSelected(paper);
    if (items.length < 2) return false;
    replaceItems(divideItems(items, paper));
    return true;
  };

  const performCombine = (paper) => {
    const roots = getTopLevelSelected(paper);
    const leaves = roots.flatMap(item => getLeafPaths(item, paper));
    if (leaves.length < 2) return false;
    const children = [];
    for (const leaf of leaves) {
      const path = pathInSpace(leaf, paper);
      path.applyMatrix = true;
      children.push(...(path.children ? path.removeChildren() : [path]));
    }
    const compound = new paper.CompoundPath({ children, insert: false });
    compound.copyAttributes(leaves[0], true);
    compound.fillRule = "evenodd";
    const outputs = new Map(roots.map(item => [item, []]));
    outputs.set(roots[0], [moveFromProject(compound, roots[0].parent)]);
    replaceItems(outputs);
    return true;
  };

  const performRelease = (paper) => {
    const roots = getTopLevelSelected(paper);
    if (roots.length !== 1 || !(roots[0] instanceof paper.CompoundPath)) return false;
    const compound = roots[0];
    const children = compound.children.map(child => {
      const path = child.clone(false);
      path.copyAttributes(compound, true);
      path.transform(compound.matrix);
      return path;
    });
    replaceItems(new Map([[compound, children]]));
    return true;
  };

  // ── Open / Close ──────────────────────────────────────────────────────────
  // Toggles selected paths between open and closed.
  // CLOSING: sets closed = true (straight line back to start).
  // OPENING: finds the break-point (first segment with segment.selected or
  //   segment.point.selected — only visible when using the Reshape tool),
  //   falls back to segment 0. Rotates so the break-point is first, then
  //   DUPLICATES it as the last segment so both endpoints overlap at the
  //   same position. The first endpoint is selected so the user can
  //   immediately drag it away; the last stays put.
  const performOpenClose = async () => {
    const paper = await addon.tab.traps.getPaper();

    const sel = paper.project.selectedItems.filter(
      (item) => item.layer?.data?.isPaintingLayer && item instanceof paper.Path && item.parent instanceof paper.Layer
    );

    if (!sel.length) return;

    for (const path of sel) {
      if (path.closed) {
        const n = path.segments.length;

        // Find break-point: prefer individually selected segment anchor,
        // then selected segment (handle or full), then fall back to 0.
        let k = path.segments.findIndex((s) => s.point?.selected);
        if (k < 0) k = path.segments.findIndex((s) => s.selected);
        if (k < 0) k = 0;

        // Snapshot in rotated order so k is first.
        const segData = [];
        for (let i = 0; i < n; i++) {
          const s = path.segments[(k + i) % n];
          segData.push({
            point: s.point.clone(),
            handleIn: s.handleIn.clone(),
            handleOut: s.handleOut.clone(),
          });
        }

        // Rebuild path with n+1 segments: rotate, then duplicate the break-point
        // as the final segment so both endpoints sit at the same position.
        path.removeSegments();
        for (const d of segData) {
          path.add(new paper.Segment(d.point, d.handleIn, d.handleOut));
        }
        // Add duplicate of the first point as the final endpoint.
        // Give it the same handleIn as the break-point segment so the curve
        // arriving from seg[n-1] → seg[n] looks identical to the original
        // closing curve that arrived into the break-point.
        path.add(
          new paper.Segment(
            segData[0].point.clone(),
            segData[0].handleIn.clone(), // preserve incoming curve tangent
            new paper.Point(0, 0) // handleOut has no effect on the last segment
          )
        );

        // The first endpoint's handleIn has no visual effect (nothing comes before
        // it on an open path), so zero it for cleanliness.
        path.firstSegment.handleIn = new paper.Point(0, 0);

        path.closed = false;

        // Select the first endpoint so the user can immediately drag it away;
        // selecting the full segment (not just the point) keeps its handles visible.
        path.firstSegment.selected = true;
      } else {
        // Closing: if the two endpoints are close enough, merge them by
        // removing the last segment (so the path closes back to the existing
        // first segment, preserving its handles).  Otherwise close with a
        // straight line.  5 paper-unit threshold ≈ one or two screen pixels
        // at normal zoom — comfortable snap without snapping when the user
        // has intentionally dragged the endpoint away.
        const MERGE_THRESHOLD = 5;
        const dist = path.firstSegment.point.getDistance(path.lastSegment.point);
        if (dist < MERGE_THRESHOLD) {
          // Preserve the curve handles of both merged endpoints.
          // lastSegment.handleIn = the curve arriving at the last point (was
          // saved from the original breakpoint when we opened the path).
          // After removal, firstSegment.handleIn controls the same join —
          // restore it so the closed path looks smooth at that point.
          const savedHandleIn = path.lastSegment.handleIn.clone();
          path.removeSegment(path.segments.length - 1);
          path.firstSegment.handleIn = savedHandleIn;
        }
        path.closed = true;
      }
    }

    triggerUpdateImage();
    deferUpdateButtonStates();
  };

  // ── Trigger scratch-paint undo snapshot ───────────────────────────────────
  // Walks up the React fiber tree to call handleUpdateImage(), which commits
  // the current paper.js canvas state to Redux and records an undo entry.
  // Also refreshes the bounding-box handles, since a boolean op can resize them.
  const triggerUpdateImage = () => {
    const canvasContainer = document.querySelector("[class*='paint-editor_canvas-container_']");
    if (!canvasContainer) return;
    let fiber = canvasContainer[addon.tab.traps.getInternalKey(canvasContainer)];
    while (fiber && typeof fiber.stateNode?.handleUpdateImage !== "function") {
      fiber = fiber.return;
    }
    if (typeof fiber?.stateNode?.handleUpdateImage === "function") {
      fiber.stateNode.handleUpdateImage();
    }
    // Same refresh mechanism scratch-paint uses after zooming.
    afterReduxRoundTrip(() => addon.tab.redux.dispatch({ type: "scratch-paint/select/REDRAW_SELECTION_BOX" }));
  };

  // ── Open/Close button in the mode-tools context bar ───────────────────
  // The mode-tools bar ([class*='mode-tools_mode-tools']) appears next to
  // Fill/Outline/Stroke in the lower-toolbar and shows context-specific
  // buttons (Curved, Pointed, Delete) when path-editing tools are active.
  // We inject Open/Close there, using the same button/icon/label classes as
  // the native buttons, so it looks like a first-class member of the bar.
  // The injection is re-run on every CHANGE_MODE dispatch because React
  // rebuilds the mode-tools children when the active tool changes.

  let modeToolsOCBtn = null; // <span role=button>
  let modeToolsOCIcon = null; // <img>
  let modeToolsOCLbl = null; // <span> label
  let modeToolsClassesApplied = false;

  // Creates the Open/Close button DOM element. Called once; the element is
  // re-inserted into whichever mode-tools bar instance is currently live.
  const buildModeToolsBtn = () => {
    modeToolsOCBtn = document.createElement("span");
    modeToolsOCBtn.setAttribute("role", "button");
    addon.tab.displayNoneWhileDisabled(modeToolsOCBtn);
    modeToolsOCIcon = document.createElement("img");
    modeToolsOCIcon.draggable = false;
    modeToolsOCIcon.src = `${addon.self.dir}/icons/open-close.svg`;
    modeToolsOCLbl = document.createElement("span");
    modeToolsOCLbl.textContent = msg("open-shape");
    modeToolsOCBtn.appendChild(modeToolsOCIcon);
    modeToolsOCBtn.appendChild(modeToolsOCLbl);
    modeToolsOCBtn.addEventListener("click", () => {
      if (addon.self.disabled) return;
      if (modDisabledClass && modeToolsOCBtn.classList.contains(modDisabledClass)) return;
      performOpenClose();
    });
  };
  buildModeToolsBtn();

  // ── Mode-tools injection ──────────────────────────────────────────────────
  // Inserts the Open/Close button after "Pointed" in the Reshape mode-tools
  // bar. Removes it in all other modes. Called on every CHANGE_MODE event
  // because React rebuilds mode-tools children when the active tool changes.
  const injectModeToolsBtn = () => {
    const mode = addon.tab.redux.state?.scratchPaint?.mode;
    if (mode !== "RESHAPE") {
      modeToolsOCBtn.remove();
      return;
    }

    // Find the dashed-border group (contains Curved + Pointed in Reshape mode).
    const dashedGroup = document.querySelector(
      "[class*='mode-tools_mode-tools_'] [class*='mode-tools_mod-dashed-border_']"
    );
    if (!dashedGroup) {
      modeToolsOCBtn.remove();
      return;
    }

    // Already live in the right place.
    if (dashedGroup.contains(modeToolsOCBtn)) return;

    // Lazily copy button/icon/label classes from the last native button in
    // the dashed group (= "Pointed") on first injection.
    if (!modeToolsClassesApplied) {
      modeToolsClassesApplied = true;
      const btns = dashedGroup.querySelectorAll("[role='button']");
      const refBtn = btns[btns.length - 1]; // "Pointed"
      if (refBtn) {
        modeToolsOCBtn.className = refBtn.className;
        const refIcon = refBtn.querySelector("img");
        const refLbl = refBtn.querySelector("span");
        if (refIcon) modeToolsOCIcon.className = refIcon.className;
        if (refLbl) modeToolsOCLbl.className = refLbl.className;
        if (modDisabledClass) modeToolsOCBtn.classList.add(modDisabledClass);
      }
    }

    // Append after "Pointed" inside the dashed-border group.
    dashedGroup.appendChild(modeToolsOCBtn);
    deferUpdateButtonStates();
  };

  addon.self.addEventListener("disabled", () => {
    modeToolsOCBtn?.remove();
  });

  const toolbarController = createPaintToolbarController({
    addon,
    inlineSection: shapingSection,
    inlineSectionClass: "sa-shaping-section",
    inlineItemSelector: ".sa-shaping-item",
    inlineIconSelector: ".sa-shaping-item-icon",
    inlineLabelSelector: ".sa-shaping-item-label",
    overflowItems: allMoreItems,
    onNativeClasses: ({ dashedBorderClass: nativeDashedBorderClass, disabledClass, inputGroupClasses }) => {
      dashedBorderClass = nativeDashedBorderClass;
      if (inputGroupClasses.length) {
        booleanOpsGroup.classList.add(...inputGroupClasses);
        compoundGroup.classList.add(...inputGroupClasses);
        offsetGroup.classList.add(...inputGroupClasses);
      }
      // Separates the boolean-set ops group and the compound group from the one after it.
      if (dashedBorderClass) {
        booleanOpsGroup.classList.add(dashedBorderClass);
        compoundGroup.classList.add(dashedBorderClass);
      }
      if (disabledClass) modDisabledClass = disabledClass;
    },
    onToolbarMutation: injectModeToolsBtn,
    onOverflowItemsMounted: ({ disabledClasses }) => {
      moreItemDisabledClasses = disabledClasses;
      deferUpdateButtonStates();
    },
    onReady: () => {
      // Cache the editor container. Re-query only when React replaces it.
      let editorContainer = null;
      const getEditorContainer = () => {
        if (!editorContainer?.isConnected)
          editorContainer = document.querySelector("[class*='paint-editor_editor-container_']");
        return editorContainer;
      };
      document.addEventListener("pointerdown", (e) => {
        if (!e.target.closest?.("[data-sa-op=subtract]")) showPunch(null);
        draggingArtwork = !!e.target.closest?.("[class*='paint-editor_canvas-container_']");
        if (draggingArtwork) punch.reset();
      }, true);
      const endDrag = () => {
        if (!draggingArtwork) return;
        draggingArtwork = false;
        deferUpdateButtonStates();
      };
      window.addEventListener("pointerup", endDrag, true);
      window.addEventListener("pointercancel", endDrag, true);
      window.addEventListener("blur", endDrag);
      document.addEventListener("mouseup", (e) => {
        if (!addon.self.disabled && getEditorContainer()?.contains(e.target)) deferUpdateButtonStates();
      });
      document.addEventListener("keyup", (e) => {
        if (!addon.self.disabled && getEditorContainer()?.contains(e.target)) deferUpdateButtonStates();
      });
      addon.tab.redux.addEventListener("statechanged", ({ detail }) => {
        const historyChanged = detail.prev?.scratchPaint?.undo !== detail.next?.scratchPaint?.undo;
        const tabChanged = detail.prev?.scratchGui?.editorTab !== detail.next?.scratchGui?.editorTab;
        if (historyChanged || tabChanged) punch.reset();
        if (historyChanged || tabChanged || detail.prev?.scratchPaint?.selectedItems !== detail.next?.scratchPaint?.selectedItems) {
          deferUpdateButtonStates();
        }
      });
      updateButtonStates();
    },
  });

  // ── Apply paper.js hotfixes ───────────────────────────────────────────
  const paper = await addon.tab.traps.getPaper();
  applyHotfixes(addon, paper);

  toolbarController.start();
}
