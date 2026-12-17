import { evenSize, getBitmapSize, getDefaultSize, MAX_SIZE } from "./bitmap-size.js";
import { createElement as el } from "./create-element.js";
import { COSTUME_LIST_SELECTOR, getSelectedCostume } from "./selected-costume.js";

const BRUSH_SIZES = [1, 2, 3, 4];

/** @typedef {import("./types.js").PixelArtState} PixelArtState */

/**
 * @param {PixelArtState} state
 */
export function createControlsModule(
  addon,
  state,
  redux,
  msg,
  canvasAdjuster,
  palette,
  animationPreview,
  paper = null
) {
  let lastCostumeKey = null;
  let lastCostume = null;
  let lastTarget = null;
  let resizePending = false;

  const isBitmap = () => redux.state.scratchPaint?.format?.startsWith("BITMAP");
  const isCostumeEditorActive = () =>
    redux.state.scratchGui?.editorTab?.activeTabIndex === 1 && !redux.state.scratchGui?.mode?.isPlayerOnly;

  // Read the active costume once so pixel mode can derive its default canvas size
  // from the real bitmap dimensions and notice when Scratch has switched costumes.
  const getCostumeInfo = () => {
    const target = addon.tab.traps.vm.editingTarget;
    const costume = getSelectedCostume(target);
    if (!costume?.size) return { target, costume, key: null, size: null };
    const scale = costume.bitmapResolution === 1 ? 2 : 1;
    const [width, height] = costume.size;
    const { rotationCenterX = width / 2, rotationCenterY = height / 2 } = costume;
    const key = `${costume.md5}:${width}:${height}:${rotationCenterX}:${rotationCenterY}:${scale}`;
    // A real one-pixel drawing can have the same dimensions and origin.
    const size =
      width === 1 && height === 1 && state.emptyBitmaps.has(costume)
        ? getDefaultSize(addon)
        : getBitmapSize(width * scale, height * scale, rotationCenterX * scale, rotationCenterY * scale);
    return { target, costume, key, size };
  };

  const updatePixelModeState = (enabled) => {
    resizePending = false;
    state.enabled = enabled;
    document.body.classList.toggle("sa-pixel-art-mode-active", enabled);
    Object.assign(state.controlsGroup.dataset, { enabled });
    Object.assign(state.toggleButton.dataset, { active: enabled });
    state.toggleButton.setAttribute("aria-pressed", enabled);
    // displayNoneWhileDisabled handles the addon lifecycle; these classes handle
    // pixel mode independently, including vector costumes and other editor tabs.
    state.palettePanel.classList.toggle("sa-pixel-art-hidden", !enabled);
    state.sizeControls.classList.toggle("sa-pixel-art-hidden", !enabled);
    animationPreview?.[enabled ? "show" : "hide"]();
  };

  const updateBrushSelection = (size) => {
    for (const button of state.brushButtons.children) {
      const selected = Number(button.dataset.size) === size;
      button.dataset.selected = selected;
      button.setAttribute("aria-pressed", selected);
    }
  };

  const setPixelMode = (enabled) => {
    state.pixelModeDesired = enabled;
    if (enabled && !canvasAdjuster.isReady()) return;
    if (state.enabled === enabled) return;
    updatePixelModeState(enabled);
    if (enabled) {
      canvasAdjuster.enable(state.pendingSize.width, state.pendingSize.height, { fitView: true });
      redux.dispatch({ type: "scratch-paint/brush-mode/CHANGE_BIT_BRUSH_SIZE", brushSize: 1 });
      updateBrushSelection(1);
    } else {
      canvasAdjuster.disable();
      palette.updatePaletteSelection();
    }
    updateBrushControlVisibility();
  };

  const updateBrushControlVisibility = async () => {
    const { mode, format } = redux.state.scratchPaint;
    const show = (mode === "BIT_BRUSH" || mode === "BIT_LINE") && format?.startsWith("BITMAP") && state.enabled;
    state.brushButtons.dataset.visible = show;
    if (show) {
      const input = await addon.tab.waitForElement("[class*='mode-tools'] input[type='number']", {
        reduxCondition: (s) => s.scratchPaint?.mode === mode,
      });
      input.classList.add("sa-pixel-art-hide-when-pixel");
    } else {
      document
        .querySelector("[class*='mode-tools'] input[type='number']")
        ?.classList.remove("sa-pixel-art-hide-when-pixel");
    }
  };

  const applySizeToInputs = (width, height) => {
    state.pendingSize = { width, height };
    if (state.widthInput) state.widthInput.value = width;
    if (state.heightInput) state.heightInput.value = height;
  };

  const updatePixelModeVisibility = (fromTargetsUpdate = false) => {
    if (!state.controlsGroup) return;
    if (addon.self.disabled || !isCostumeEditorActive() || !canvasAdjuster.isReady()) {
      canvasAdjuster.disable();
      updatePixelModeState(false);
      updateBrushControlVisibility();
      return;
    }
    const bitmap = isBitmap();
    state.controlsGroup.classList.toggle("sa-pixel-art-hidden", !bitmap);

    if (!bitmap) {
      lastCostume = null;
      if (state.enabled) {
        updatePixelModeState(false);
        canvasAdjuster.disable();
        updateBrushControlVisibility();
      }
      return;
    }

    const { target, costume, key, size } = getCostumeInfo();
    // Conversion is asynchronous. The VM still reports SVG bounds until
    // it has encoded the bitmap, including its new pixel-space origin.
    if (!costume || costume.dataFormat === "svg") return;
    const selectionChanged = costume !== lastCostume || target !== lastTarget;
    if (selectionChanged) resizePending = false;
    const previousSize = state.pendingSize;
    // updateBitmap changes the origin synchronously but encodes the size
    // asynchronously. Don't combine a new origin with the previous dimensions
    // when Scratch dispatches a view update in between.
    if (selectionChanged || (fromTargetsUpdate && key !== lastCostumeKey)) {
      lastCostume = costume;
      lastTarget = target;
      lastCostumeKey = key;
      const desired = size || getDefaultSize(addon);
      // The first dimension's PNG may finish encoding while the user is
      // typing in the second input. Don't overwrite that uncommitted edit.
      if (!resizePending || desired.width !== previousSize.width || desired.height !== previousSize.height) {
        applySizeToInputs(desired.width, desired.height);
      }
    }

    if (state.pixelModeDesired && !state.enabled) {
      setPixelMode(true);
      return;
    }

    if (state.enabled) {
      const { width, height } = state.pendingSize;
      const sizeChanged = width !== previousSize.width || height !== previousSize.height;
      // Keep the user's zoom and pan when switching between equal-sized costumes.
      canvasAdjuster.enable(width, height, { fitView: selectionChanged && sizeChanged });
    }
  };

  const onTargetsUpdate = () => {
    // Running scripts also emit targetsUpdate for position and other sprite
    // properties. Only refresh for costume changes while the editor is mounted.
    if (addon.self.disabled || !isCostumeEditorActive() || !isBitmap() || !canvasAdjuster.isReady()) return;
    const { target, costume, key } = getCostumeInfo();
    if (
      costume !== lastCostume ||
      target !== lastTarget ||
      key !== lastCostumeKey ||
      (state.pixelModeDesired && !state.enabled)
    ) {
      updatePixelModeVisibility(true);
    }
  };

  const createInput = (dimension) => {
    const input = el("input", {
      type: "number",
      min: "2",
      max: String(MAX_SIZE[dimension]),
      step: "2",
      value: state.pendingSize[dimension],
      className: addon.tab.scratchClass("input_input-form", "input_input-small"),
    });

    const commitSizeIfDirty = () => {
      // Keep incomplete edits out of the active canvas and the save path.
      if (input.value === "" || +input.value === state.pendingSize[dimension]) {
        input.value = state.pendingSize[dimension];
        return;
      }
      const value = evenSize(+input.value, MAX_SIZE[dimension]);
      input.value = value;
      if (value === state.pendingSize[dimension]) return;
      state.pendingSize[dimension] = value;
      if (state.enabled) {
        resizePending = true;
        if (isBitmap() && typeof paper?.tool?.onUpdateImage === "function") {
          // Save synchronously so a quick switch can't resize a different costume.
          paper.tool.onUpdateImage();
        }
        const { width, height } = state.pendingSize;
        applySizeToInputs(width, height);
        canvasAdjuster.enable(width, height);
      }
    };

    input.onchange = commitSizeIfDirty;
    input.onblur = commitSizeIfDirty;
    input.onkeydown = (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        commitSizeIfDirty();
        input.blur();
      }
    };
    return input;
  };

  const setupControls = async () => {
    const wrapper = el("div", {
      className: addon.tab.scratchClass("button-group_button-group", {
        others: "sa-pixel-art-controls sa-pixel-art-hidden",
      }),
    });
    wrapper.dataset.enabled = false;
    addon.tab.displayNoneWhileDisabled(wrapper);

    const toggleIcon = el("img", {
      src: `${addon.self.dir}/icons/pixel-mode.svg`,
      alt: "",
      className: addon.tab.scratchClass("paint-editor_button-group-button-icon", {
        others: "sa-pixel-art-toggle-icon",
      }),
      draggable: false,
    });
    const toggle = el(
      "button",
      {
        type: "button",
        className: addon.tab.scratchClass("button_button", "paint-editor_button-group-button", {
          others: "sa-pixel-art-toggle",
        }),
        title: msg("pixelModeButton"),
        ariaLabel: msg("pixelModeButton"),
      },
      [toggleIcon]
    );
    toggle.dataset.active = false;
    toggle.onclick = () => setPixelMode(!state.enabled);
    toggle.setAttribute("aria-pressed", false);

    const sizeDiv = el("div", { className: "sa-pixel-art-size sa-pixel-art-hidden" });
    const widthInput = createInput("width");
    const heightInput = createInput("height");
    sizeDiv.append(widthInput, el("span", {}, ["x"]), heightInput);
    // Save each dimension immediately, but fit only once when the user
    // leaves the pair of inputs (including pressing Enter).
    sizeDiv.addEventListener("focusout", (event) => {
      if (!resizePending || sizeDiv.contains(event.relatedTarget)) return;
      resizePending = false;
      const { width, height } = state.pendingSize;
      canvasAdjuster.enable(width, height, { fitView: true });
    });

    wrapper.append(sizeDiv, el("div", { className: "sa-pixel-art-toggle-wrapper" }, [toggle]));
    Object.assign(state, {
      toggleButton: toggle,
      controlsGroup: wrapper,
      sizeControls: sizeDiv,
      widthInput,
      heightInput,
    });

    const brushContainer = el("div", { className: "sa-pixel-art-brush" });
    brushContainer.dataset.visible = false;
    addon.tab.displayNoneWhileDisabled(brushContainer);

    BRUSH_SIZES.forEach((size) => {
      const preview = el("span", { className: "sa-pixel-art-brush-preview" });
      Object.assign(preview.style, { width: `${size * 5}px`, height: `${size * 5}px` });
      const btn = el(
        "button",
        {
          type: "button",
          className: "sa-pixel-art-brush-button",
          title: msg("brushSizeTooltip", { size }),
          ariaLabel: msg("brushSize", { size }),
        },
        [preview]
      );
      btn.dataset.size = size;
      btn.onclick = () => {
        redux.dispatch({ type: "scratch-paint/brush-mode/CHANGE_BIT_BRUSH_SIZE", brushSize: size });
        updateBrushSelection(size);
      };
      brushContainer.appendChild(btn);
    });

    state.brushButtons = brushContainer;
    updateBrushSelection(redux.state.scratchPaint?.bitBrushSize ?? 1);
    updateBrushControlVisibility();

    const costumeListObserver = new MutationObserver(() => {
      onTargetsUpdate();
      palette.onCostumeSelectionChange();
    });
    while (true) {
      const zoomControls = await addon.tab.waitForElement("[class*='paint-editor_zoom-controls_']", {
        markAsSeen: true,
        reduxEvents: [
          "scratch-gui/navigation/ACTIVATE_TAB",
          "scratch-gui/targets/UPDATE_TARGET_LIST",
          "scratch-paint/formats/CHANGE_FORMAT",
        ],
        reduxCondition: (store) =>
          store.scratchGui.editorTab.activeTabIndex === 1 && !store.scratchGui.mode.isPlayerOnly,
      });

      const resetButton = zoomControls.querySelectorAll("[class*='paint-editor_button-group-button_']")[1];
      resetButton.addEventListener("click", () => {
        if (addon.self.disabled || !state.enabled) return;
        // Fit on the next frame, after Scratch's own reset and selection updates.
        canvasAdjuster.enable(state.pendingSize.width, state.pendingSize.height, { fitView: true });
      });

      // This space uses row-reverse: order 3 places pixel controls to the left
      // of paint snapping (2) and onion skinning (1), regardless of load order.
      addon.tab.appendToSharedSpace({ space: "paintEditorZoomControls", element: wrapper, order: 3 });

      costumeListObserver.disconnect();
      const costumeList = document.querySelector(COSTUME_LIST_SELECTOR);
      if (costumeList) {
        costumeListObserver.observe(costumeList, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ["class"],
        });
      }
      palette.onCostumeSelectionChange();

      const container = await addon.tab.waitForElement("[class*='mode-tools']");
      if (!container.contains(brushContainer)) container.appendChild(brushContainer);
      updateBrushControlVisibility();
      updatePixelModeVisibility();
    }
  };

  const handleDisabled = () => {
    state.pixelModeDesired = false;
    canvasAdjuster.disable();
    updatePixelModeState(false);
    if (state.brushButtons) updateBrushControlVisibility();
    document.body.classList.remove("sa-pixel-art-mode-active");
  };
  const handleReenabled = () => {
    state.pixelModeDesired = addon.settings.get("enableByDefault");
    updatePixelModeState(false);
    canvasAdjuster.disable();
    updateBrushControlVisibility();
    updatePixelModeVisibility();
  };

  return {
    setPixelMode,
    updateBrushSelection,
    updateBrushControlVisibility,
    updatePixelModeVisibility,
    onTargetsUpdate,
    setupControls,
    handleDisabled,
    handleReenabled,
  };
}
