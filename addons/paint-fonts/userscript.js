import hookTextTool, { setAlignment } from "./text-tool.js";
import createFontPicker from "./font-picker.js";
import createFontWeightControl from "./font-weight.js";
import { fontFor, isBold } from "./google-fonts.js";
import hookEditableFonts, { clearSavedFont, hasSavedFont, projectFontNames } from "./editable-fonts.js";
const fontDropdownSelector = '[class*="font-dropdown_font-dropdown_"]';
const caretClassPrefix = "dropdown_dropdown-icon_";
const fontGroupClass = "sa-paint-fonts-font-group";

const isVectorTextEditor = (state) =>
  state?.scratchPaint?.mode === "TEXT" &&
  state.scratchGui?.editorTab?.activeTabIndex === 1 &&
  !state.scratchGui.mode?.isPlayerOnly;

export default async function ({ addon, msg }) {
  const paper = await addon.tab.traps.getPaper();
  const textTool = hookTextTool(addon, paper);
  let fontPreview;
  const usesExportFallback = hookEditableFonts({ addon, paper, clearPreview: clearFontPreview });

  const toolbar = document.createElement("div");
  toolbar.className = "sa-paint-fonts";
  toolbar.setAttribute("role", "group");
  toolbar.setAttribute("aria-label", msg("text-formatting"));
  // Scratch ends text editing on document mousedown outside the canvas and textarea.
  toolbar.addEventListener("mousedown", (event) => event.stopPropagation());
  toolbar.addEventListener("keydown", (event) => {
    if (event.key !== " " || event.isComposing || !event.target.matches("button, summary")) return;
    // Activate controls before Scratch's document handler can swallow Space.
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) event.target.click();
  });

  const addIcon = (control, name, label) => {
    control.className = "sa-paint-fonts-control";
    control.title = label;
    control.setAttribute("aria-label", label);
    const icon = document.createElement("span");
    icon.className = `sa-paint-fonts-icon sa-paint-fonts-${name}`;
    icon.setAttribute("aria-hidden", "true");
    control.appendChild(icon);
  };

  const createIconButton = (name) => {
    const button = document.createElement("button");
    button.type = "button";
    addIcon(button, name, msg(name));
    // Mouse clicks on toggles keep the caret in Scratch's textarea.
    button.addEventListener("mousedown", (event) => event.preventDefault());
    return button;
  };
  const bold = createIconButton("bold");
  const fontControls = document.createElement("div");
  fontControls.className = "sa-paint-fonts-segment";
  const alignment = document.createElement("div");
  alignment.className = "sa-paint-fonts-segment sa-paint-fonts-alignment";
  alignment.setAttribute("role", "group");
  alignment.setAttribute("aria-label", msg("alignment"));
  const alignButtons = ["left", "center", "right"].map((justification) => {
    const button = createIconButton(justification);
    button.addEventListener("click", () => {
      const text = getText();
      if (text && text.justification !== justification) apply((text) => setAlignment(text, justification));
    });
    alignment.append(button);
    return { button, justification };
  });
  alignment.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) event.target.click();
  });

  const spacing = document.createElement("details");
  spacing.className = "sa-paint-fonts-segment";
  let spacingPreview = null;
  const summary = document.createElement("summary");
  addIcon(summary, "spacing", msg("line-spacing"));
  const caret = document.createElement("img");
  caret.alt = "";
  caret.draggable = false;
  caret.className = "sa-paint-fonts-caret";
  summary.appendChild(caret);

  const popup = document.createElement("label");
  popup.className = "sa-paint-fonts-popup";
  const label = document.createElement("span");
  label.textContent = msg("line-spacing");
  const value = document.createElement("span");
  const formatPercent = new Intl.NumberFormat(msg.locale, { style: "percent" });
  const range = Object.assign(document.createElement("input"), { type: "range", min: "50", max: "250" });
  range.setAttribute("aria-label", msg("line-spacing"));
  popup.append(label, value, range);
  spacing.append(summary, popup);
  const fontPicker = createFontPicker({
    msg,
    getText,
    getTool: getFontTool,
    getCurrentFont: () => fontPreview?.family || getText()?.fontFamily || getTextTool()?.font,
    getProjectFonts: () => projectFontNames(addon.tab.traps.vm.runtime.targets),
    applyFont,
    previewFont,
    clearPreview: clearFontPreview,
    updateWeight: updateFontWeight,
  });
  const fontWeight = createFontWeightControl({
    msg,
    button: bold,
    getText,
    getTool: getTextTool,
    applyFont,
    applyBold: (weight) => apply((text) => (text.fontWeight = weight)),
    beforeClick() {
      fontPicker.close();
      closeSpacing();
    },
  });
  fontControls.append(fontPicker.element, fontWeight.element);
  const exportStatus = document.createElement("div");
  exportStatus.className = "sa-paint-fonts-export-status";
  exportStatus.setAttribute("role", "status");
  toolbar.append(fontControls, alignment, spacing, exportStatus);

  function getTextTool() {
    if (addon.self.disabled || !isVectorTextEditor(addon.tab.redux.state)) return null;
    const tool = paper.tool;
    return typeof tool?.resizeGuide === "function" && !tool.isBitmap ? tool : null;
  }

  function getFontTool() {
    const tool = getTextTool();
    return tool && (getText() || !paper.project.selectedItems.length) ? tool : null;
  }

  function getText() {
    const tool = getTextTool();
    if (!tool) return null;
    if (tool.mode === "TEXT_EDIT_MODE") return tool.textBox?.isInserted() ? tool.textBox : null;
    const items = paper.project.selectedItems.filter((item) => item instanceof paper.PointText);
    return items.length === 1 ? items[0] : null;
  }

  function showSpacing(percent) {
    value.textContent = formatPercent.format(percent / 100);
    range.setAttribute("aria-valuetext", value.textContent);
  }

  function syncExportStatus() {
    if (fontPreview) return;
    const message = usesExportFallback(getText()) ? msg("font-export-fallback", { font: "Sans Serif" }) : "";
    if (exportStatus.textContent !== message) exportStatus.textContent = message;
  }

  // Let Scratch's textarea handler update the Paper text before checking its outline.
  document.addEventListener("input", (event) => {
    if (event.target === getTextTool()?.element) syncExportStatus();
  });

  function sync() {
    const text = getText();
    fontPicker.update(getFontTool(), text);
    syncExportStatus();
    if (spacingPreview?.text === text && spacingPreview.tool === paper.tool) return;
    cancelSpacingPreview();
    for (const { button, justification } of alignButtons) {
      button.disabled = !text;
      button.setAttribute("aria-pressed", String(text?.justification === justification));
    }
    range.disabled = !text;
    summary.setAttribute("aria-disabled", !text);
    summary.tabIndex = text ? 0 : -1;
    if (!text) spacing.open = false;
    if (text) {
      const percent = Math.round((text.leading / text.fontSize) * 100);
      // Existing imported artwork may use spacing outside the usual slider range.
      range.min = Math.min(50, percent);
      range.max = Math.max(250, percent);
      range.value = percent;
      showSpacing(percent);
    }
  }

  function updateFontWeight(font) {
    const text = getText();
    const usesTextWeight = !font || font.family.native || !!font.bold;
    const pressed = usesTextWeight && isBold(fontPreview || text);
    fontWeight.update(text, font?.family.native ? undefined : font, pressed);
  }

  function saveText(tool, text) {
    if (!text.content.trim()) return;
    const selected = text.selected;
    // Scratch selects the text when recording a typing snapshot so Undo can recover it.
    text.selected = true;
    try {
      tool.onUpdateImage();
    } finally {
      text.selected = selected;
    }
  }

  function savePendingTyping(tool, text) {
    if (tool.lastTypeEvent) {
      tool.lastTypeEvent = null;
      saveText(tool, text);
    }
  }

  function apply(change) {
    const text = getText();
    if (!text) return;
    cancelSpacingPreview();
    const tool = paper.tool;
    savePendingTyping(tool, text);
    change(text, tool);
    textTool.refresh(tool, text);
    saveText(tool, text);
    sync();
  }

  function updateFontPreview(text, tool, family, weight) {
    text.fontFamily = family;
    text.fontWeight = weight;
    if (paper.tool === tool && tool.mode === "TEXT_EDIT_MODE" && tool.textBox === text) {
      tool.element.style.fontFamily = family;
      textTool.refresh(tool, text);
    }
  }

  function previewFont(text, font) {
    if (!text) return;
    fontWeight.close();
    clearFontPreview();
    const tool = paper.tool;
    fontPreview = { text, tool, family: text.fontFamily, fontWeight: text.fontWeight };
    updateFontPreview(text, tool, font.name, font.family.native ? text.fontWeight : "normal");
  }

  function clearFontPreview() {
    if (!fontPreview) return;
    const { text, tool, family, fontWeight } = fontPreview;
    fontPreview = null;
    updateFontPreview(text, tool, family, fontWeight);
  }

  function applyFont(text, font) {
    fontWeight.close();
    clearFontPreview();
    if (!text) {
      paper.tool.changeFont(font.name);
      return;
    }
    if (text.fontFamily !== font.name || hasSavedFont(text)) {
      apply((text, tool) => {
        clearSavedFont(text);
        text.fontFamily = font.name;
        if (!font.family.native) text.fontWeight = "normal";
        tool.changeFont(font.name);
      });
    }
    const tool = paper.tool;
    if (tool.mode === "TEXT_EDIT_MODE") tool.element.focus({ preventScroll: true });
  }

  function cancelSpacingPreview() {
    if (!spacingPreview) return;
    const { tool, text, leading } = spacingPreview;
    spacingPreview = null;
    text.leading = leading;
    if (paper.tool === tool && getText() === text) textTool.refresh(tool, text);
  }

  function closeSpacing() {
    cancelSpacingPreview();
    spacing.open = false;
  }

  range.addEventListener("input", () => {
    const text = getText();
    if (!spacing.open || !text) return;
    const tool = paper.tool;
    if (spacingPreview?.text !== text || spacingPreview.tool !== tool) {
      cancelSpacingPreview();
      savePendingTyping(tool, text);
      spacingPreview = { tool, text, leading: text.leading };
    }
    const percent = range.valueAsNumber;
    const { leading } = spacingPreview;
    // Returning to the original slider step preserves spacing that rounds to that step.
    text.leading = percent === Math.round((leading / text.fontSize) * 100) ? leading : (text.fontSize * percent) / 100;
    textTool.refresh(tool, text);
    showSpacing(percent);
  });
  // Preview on input and take a single Scratch undo snapshot when the adjustment ends.
  range.addEventListener("change", () => {
    if (!spacingPreview) return;
    const { tool, text, leading } = spacingPreview;
    if (paper.tool === tool && getText() === text) {
      spacingPreview = null;
      if (text.leading !== leading) saveText(tool, text);
    }
    sync();
  });
  range.addEventListener("pointercancel", () => {
    cancelSpacingPreview();
    sync();
  });
  spacing.addEventListener("toggle", () => {
    if (!spacing.open) {
      cancelSpacingPreview();
      sync();
    }
  });
  summary.addEventListener("click", (event) => {
    if (range.disabled) event.preventDefault();
  });
  let blockOutsideClick = false;
  document.addEventListener(
    "pointerdown",
    (event) => {
      blockOutsideClick = false;
      if (!fontWeight.element.contains(event.target)) fontWeight.close();
      if (spacing.open && !spacing.contains(event.target)) closeSpacing();
      if (!fontPicker.element.contains(event.target)) {
        if (event.button === 0 && !fontPicker.applySelection()) {
          // Keep Scratch's edit target alive until the selected font can be applied.
          blockOutsideClick = true;
          event.preventDefault();
          event.stopImmediatePropagation();
        }
      } else if (spacing.open) closeSpacing();
    },
    true
  );
  document.addEventListener(
    "click",
    (event) => {
      if (!blockOutsideClick || !event.detail) return;
      blockOutsideClick = false;
      event.preventDefault();
      event.stopImmediatePropagation();
    },
    true
  );
  spacing.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !spacing.open) return;
    event.stopPropagation();
    closeSpacing();
    summary.focus();
  });

  function updateToolbar() {
    const show = !addon.self.disabled && isVectorTextEditor(addon.tab.redux.state);
    const fontDropdown = show ? document.querySelector(fontDropdownSelector) : null;
    const fontGroup = fontDropdown?.closest('[class*="input-group_input-group_"]');
    if (toolbar.parentElement !== (fontGroup ?? null)) {
      // Scratch reuses the input group across tools, so remove our child and styling explicitly.
      closeSpacing();
      fontWeight.close();
      toolbar.parentElement?.classList.remove(fontGroupClass);
      if (fontGroup) {
        const fontCaret = fontDropdown.querySelector(`img[class*="${caretClassPrefix}"]`);
        if (fontCaret) {
          // Reuse Scratch's image and base class so editor themes recolor both carets together.
          const iconClass = [...fontCaret.classList].find((name) => name.startsWith(caretClassPrefix));
          for (const image of [caret, fontPicker.caret, fontWeight.caret]) {
            image.className = `sa-paint-fonts-caret ${iconClass}`;
            image.src = fontCaret.src;
          }
        }
        fontGroup.appendChild(toolbar);
        fontGroup.classList.add(fontGroupClass);
        const text = getText();
        if (text && paper.tool.mode === "TEXT_EDIT_MODE") textTool.refresh(paper.tool, text);
      } else {
        toolbar.remove();
      }
    }
    sync();
  }

  addon.tab.redux.addEventListener("statechanged", ({ detail: { prev, next } }) => {
    const enteringText = isVectorTextEditor(next);
    if (isVectorTextEditor(prev) !== enteringText) {
      const previousFont = enteringText ? prev?.scratchPaint?.font : null;
      // Wait for Scratch to reconcile the mode tools before moving the toolbar.
      queueMicrotask(() => {
        // Scratch replaces custom fonts on activation. Restore the default only for new text.
        const tool = getFontTool();
        if (tool && !getText() && fontFor(previousFont) && addon.tab.redux.state.scratchPaint.font === "Sans Serif") {
          tool.changeFont(previousFont);
        }
        updateToolbar();
      });
    } else if (
      prev?.scratchPaint?.textEditTarget !== next.scratchPaint?.textEditTarget ||
      prev?.scratchPaint?.selectedItems !== next.scratchPaint?.selectedItems ||
      prev?.scratchPaint?.font !== next.scratchPaint?.font
    ) {
      queueMicrotask(sync);
    }
  });
  addon.self.addEventListener("disabled", () => {
    updateToolbar();
    textTool.clearOverlay(paper.tool);
  });
  addon.self.addEventListener("reenabled", updateToolbar);

  while (true) {
    await addon.tab.waitForElement(fontDropdownSelector, {
      markAsSeen: true,
      reduxCondition: isVectorTextEditor,
    });
    updateToolbar();
  }
}
