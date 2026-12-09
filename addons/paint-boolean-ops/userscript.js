import { createPaintActions } from "./paint-actions.js";
import { applyHotfixes } from "./hotfixes.js";
import { createPaintToolbarController } from "./toolbar-controller.js";
import {
  cleanResult,
  getLeafPaths,
  getPaintingSelected,
  getTopLevelSelected,
  getVisiblePaintTargets,
} from "./paper-helpers.js";
import {
  clipItem,
  divideItems,
  moveFromProject,
  operationBudget,
  pathInSpace,
  replaceItems,
  unionRegions,
} from "./boolean-operations.js";

export default async function ({ addon, msg }) {
  await addon.tab.redux.initialize();
  await addon.tab.scratchClassReady();

  // Mangled disabled-state class, populated after first DOM injection.
  let modDisabledClass = "";
  // Dashed-border separator class, populated after first DOM injection.
  let dashedBorderClass = "";

  // ── "Shaping" section: inline on wide toolbar, collapsed dropdown on narrow ──
  const shapingSection = document.createElement("div");
  shapingSection.className = "sa-shaping-section";
  shapingSection.setAttribute("dir", "");
  addon.tab.displayNoneWhileDisabled(shapingSection);

  function createButtons(op, description) {
    const inline = document.createElement("span");
    inline.setAttribute("role", "button");
    inline.dataset.saOp = op;
    inline.title = msg(description);
    const icon = document.createElement("img");
    icon.draggable = false;
    icon.src = `${addon.self.dir}/icons/${op}.svg`;
    const label = document.createElement("span");
    label.textContent = msg(op);
    inline.append(icon, label);

    // Scratch supplies different native classes when it mounts the More menu.
    const more = inline.cloneNode(true);
    addon.tab.displayNoneWhileDisabled(more);
    inline.className = "sa-shaping-item";
    icon.className = "sa-shaping-item-icon";
    label.className = "sa-shaping-item-label";
    return [inline, more];
  }

  const [uniteBtn, moreUniteBtn] = createButtons("unite", "unite-desc");
  const [subtractBtn, moreSubtractBtn] = createButtons("subtract", "subtract-alt");
  const [intersectBtn, moreIntersectBtn] = createButtons("intersect", "intersect-alt");
  const [compoundBtn, moreCompoundBtn] = createButtons("combine", "combine-desc");
  const [offsetBtn, moreOffsetBtn] = createButtons("offset", "offset-desc");
  const allMoreItems = [moreUniteBtn, moreSubtractBtn, moreIntersectBtn, moreCompoundBtn, moreOffsetBtn];

  const makeGroup = (...items) => {
    const group = document.createElement("div");
    group.append(...items);
    return group;
  };
  const booleanOpsGroup = makeGroup(uniteBtn, subtractBtn, intersectBtn);
  const compoundGroup = makeGroup(compoundBtn);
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
      void paintActions.performPaintedUnite(btn);
      return;
    }
    if ([...btn.classList].some((name) => name.includes("mod-disabled"))) return;
    const rect = btn.getBoundingClientRect();
    try {
      if (op === "offset") return await paintActions.performOffset(btn);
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
      paintActions.reportPaintFailure(error, rect);
    }
  };
  shapingSection.addEventListener("click", handleClick);

  for (const button of allMoreItems) button.addEventListener("click", handleClick);
  const moreMenuDisabledClass = addon.tab.scratchClass("fixed-tools_mod-disabled");

  // ── Enable/disable buttons based on current paper.js selection ─────────
  // Runs fn after React's next two paint frames. This is necessary because
  // triggerUpdateImage() round-trips through Redux, resetting paper.js
  // selectedItems — callers must read selection only after that settles.
  const afterReduxRoundTrip = (fn) => requestAnimationFrame(() => requestAnimationFrame(fn));

  // Schedules updateButtonStates once the round-trip above has settled.
  const deferUpdateButtonStates = () => afterReduxRoundTrip(updateButtonStates);

  let paintModifier = false;
  let divideModifier = false;
  const updateModifier = (event) => {
    const next = !!(event.ctrlKey || event.metaKey);
    if (next === paintModifier && !!event.altKey === divideModifier) return;
    divideModifier = !!event.altKey;
    paintModifier = next;
    deferUpdateButtonStates();
  };
  document.addEventListener("keydown", updateModifier);
  document.addEventListener("keyup", updateModifier);
  window.addEventListener("blur", updateModifier);
  const paintActions = createPaintActions({ addon, msg, deferUpdateButtonStates, getPaintEditorStateNode });

  // Include paths inside Groups and CompoundPaths, not only top-level shapes.
  const getOpenClosePaths = (paper) =>
    paper.project.selectedItems.filter((item) => item.layer?.data?.isPaintingLayer && item instanceof paper.Path);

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
    const sel = getTopLevelSelected(paper);
    const hasText = sel.some((item) => item instanceof paper.PointText);
    const offsetTargets = getVisiblePaintTargets(paper, sel);
    paintActions.updateOutlineButton(offsetTargets, paper);
    const hasMultiple = sel.length >= 2;
    const hasCompound = sel.some((item) => item instanceof paper.CompoundPath);
    const effectiveLeafCount = getPaintingSelected(paper).length;
    const enabled = (op) => {
      if (op === "unite" && paintModifier) return offsetTargets.length > 0;
      if (op === "unite") return hasText || effectiveLeafCount >= 2;
      if (op === "intersect" && divideModifier) return effectiveLeafCount >= 2;
      if (op === "offset") return offsetTargets.length > 0;
      if (op === "combine" || op === "release") return hasMultiple || hasCompound;
      return hasMultiple;
    };
    if (modDisabledClass) {
      for (const btn of shapingSection.querySelectorAll("[data-sa-op]")) {
        btn.classList.toggle(modDisabledClass, !enabled(btn.dataset.saOp));
      }
    }
    const disabledClasses = [moreMenuDisabledClass, modDisabledClass].filter(Boolean);
    for (const btn of allMoreItems) {
      for (const cls of disabledClasses) {
        btn.classList.toggle(cls, !enabled(btn.dataset.saOp));
      }
    }
    const compoundOp = !hasMultiple && hasCompound ? "release" : "combine";
    for (const button of [compoundBtn, moreCompoundBtn]) {
      button.dataset.saOp = compoundOp;
      button.title = msg(`${compoundOp}-desc`);
      button.querySelector("img").src = `${addon.self.dir}/icons/${compoundOp}.svg`;
      button.querySelector("span").textContent = msg(compoundOp);
    }
    const paths = getOpenClosePaths(paper);
    const allOpen = paths.length > 0 && paths.every((p) => !p.closed);
    const openCloseLabel = allOpen ? msg("close-shape") : msg("open-shape");
    const openCloseDesc = allOpen ? msg("close-shape-desc") : msg("open-shape-desc");
    // Update the mode-tools context bar button if it exists.
    if (modeToolsOCLbl) modeToolsOCLbl.textContent = openCloseLabel;
    if (modeToolsOCBtn) {
      modeToolsOCBtn.title = openCloseDesc;
      if (modDisabledClass) modeToolsOCBtn.classList.toggle(modDisabledClass, !paths.length);
    }
  };

  const performCut = async (paper, op, shift, keep) => {
    const roots = getTopLevelSelected(paper);
    if (roots.length < 2) return false;
    const prepare = operationBudget(roots);
    // Normal Subtract cuts each selected item below the frontmost one.
    const punch = op === "subtract" && !shift;
    const targets = punch ? roots.slice(0, -1) : roots.slice(0, 1);
    const cutters = punch ? roots.slice(-1) : roots.slice(1);
    const regions = [];
    const painted = [];
    for (const cutter of cutters) {
      const leaves = getLeafPaths(cutter, paper);
      if (op === "intersect") {
        // One group is a single clip mask; each additional selected root clips again.
        regions.push(
          unionRegions(
            leaves.map((leaf) => pathInSpace(leaf, paper)),
            prepare
          )
        );
      } else {
        for (const leaf of leaves) {
          if (leaf.hasStroke()) painted.push(leaf);
          else regions.push(pathInSpace(leaf, paper));
        }
      }
    }
    if (painted.length) {
      const region = await paintActions.preparePaintedCutter(paper, painted);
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
    replaceItems(outputs, keep ? cutters : [], punch || !keep);
    return true;
  };

  const performUnite = (paper, keep) => {
    const items = getPaintingSelected(paper);
    if (!items.length || (items.length === 1 && !(items[0] instanceof paper.PointText))) return false;
    const bottom = items[0];
    const check = operationBudget(items);
    const result = cleanResult(
      unionRegions(
        items.map((item) => pathInSpace(item, paper)),
        check
      )
    );
    const outputs = new Map(items.map((item) => [item, []]));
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
    const leaves = roots.flatMap((item) => getLeafPaths(item, paper));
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
    const outputs = new Map(roots.map((item) => [item, []]));
    outputs.set(roots[0], [moveFromProject(compound, roots[0].parent)]);
    replaceItems(outputs);
    return true;
  };

  const performRelease = (paper) => {
    const roots = getTopLevelSelected(paper);
    if (roots.length !== 1 || !(roots[0] instanceof paper.CompoundPath)) return false;
    const compound = roots[0];
    const children = compound.children.map((child) => {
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

    const paths = getOpenClosePaths(paper);
    if (!paths.length) return;

    for (const path of paths) {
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

  function getPaintEditorStateNode() {
    const canvas = document.querySelector("[class*='paint-editor_canvas-container_']");
    if (!canvas) return null;
    let fiber = canvas[addon.tab.traps.getInternalKey(canvas)];
    while (fiber && typeof fiber.stateNode?.handleUpdateImage !== "function") fiber = fiber.return;
    return fiber?.stateNode ?? null;
  }

  const triggerUpdateImage = () => {
    const editor = getPaintEditorStateNode();
    if (!editor) return;
    editor.handleUpdateImage();
    // Same refresh mechanism scratch-paint uses after zooming.
    afterReduxRoundTrip(() => addon.tab.redux.dispatch({ type: "scratch-paint/select/REDRAW_SELECTION_BOX" }));
  };

  // ── Open/Close button in the mode-tools context bar ───────────────────
  // Open/Close belongs to Reshape's Curved/Pointed group beside Fill and Outline.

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
  // Open/Close belongs to Reshape's sub-toolbar, which changes independently
  // of the fixed toolbar/More menu, so we watch it separately.
  const modeToolsGroupSelector = "[class*='mode-tools_mode-tools_'] [class*='mode-tools_mod-dashed-border_']";
  const isReshapeState = (state) =>
    state?.scratchGui?.editorTab?.activeTabIndex === 1 &&
    !state.scratchGui?.mode?.isPlayerOnly &&
    state.scratchPaint?.mode === "RESHAPE";
  const showOpenCloseButton = () => !addon.self.disabled && isReshapeState(addon.tab.redux.state);

  const removeModeToolsBtn = () => {
    modeToolsOCBtn.remove();
  };

  const injectModeToolsBtn = (dashedGroup) => {
    if (!showOpenCloseButton() || !dashedGroup) {
      removeModeToolsBtn();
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

  // React can replace the Curved/Pointed group after tool or layout changes.
  // Watch each new group so Open/Close is added without waiting for More.
  const watchModeTools = async () => {
    while (true) {
      const dashedGroup = await addon.tab.waitForElement(modeToolsGroupSelector, {
        markAsSeen: true,
        condition: showOpenCloseButton,
        reduxCondition: isReshapeState,
      });
      injectModeToolsBtn(dashedGroup);
    }
  };
  watchModeTools();

  // React can also reuse the same group, so recheck it after React updates.
  const syncModeToolsBtn = () =>
    afterReduxRoundTrip(() => injectModeToolsBtn(document.querySelector(modeToolsGroupSelector)));

  addon.tab.redux.addEventListener("statechanged", ({ detail }) => {
    if (isReshapeState(detail.prev) === isReshapeState(detail.next)) return;
    // Remove now so React cannot carry the button into Select or Text, then
    // recheck after React finishes updating the mode-tools bar.
    if (!isReshapeState(detail.next)) removeModeToolsBtn();
    syncModeToolsBtn();
  });

  addon.self.addEventListener("disabled", () => {
    removeModeToolsBtn();
  });
  addon.self.addEventListener("reenabled", () => {
    syncModeToolsBtn();
  });
  syncModeToolsBtn();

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
    onOverflowItemsMounted: deferUpdateButtonStates,
    onReady: () => {
      // Cache the editor container. Re-query only when React replaces it.
      let editorContainer = null;
      const getEditorContainer = () => {
        if (!editorContainer?.isConnected)
          editorContainer = document.querySelector("[class*='paint-editor_editor-container_']");
        return editorContainer;
      };
      document.addEventListener("mouseup", (e) => {
        if (!addon.self.disabled && getEditorContainer()?.contains(e.target)) deferUpdateButtonStates();
      });
      document.addEventListener("keyup", (e) => {
        if (!addon.self.disabled && getEditorContainer()?.contains(e.target)) deferUpdateButtonStates();
      });
      // Scratch can change the selection while keyboard focus is outside the editor.
      addon.tab.redux.addEventListener("statechanged", ({ detail: { prev, next } }) => {
        if (!addon.self.disabled && prev?.scratchPaint?.selectedItems !== next?.scratchPaint?.selectedItems) {
          deferUpdateButtonStates();
        }
      });
      addon.self.addEventListener("reenabled", deferUpdateButtonStates);
      updateButtonStates();
    },
  });

  // ── Apply paper.js hotfixes ───────────────────────────────────────────
  const paper = await addon.tab.traps.getPaper();
  applyHotfixes(addon, paper);

  toolbarController.start();
}
