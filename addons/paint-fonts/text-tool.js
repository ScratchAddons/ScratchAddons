import { fontFor } from "./google-fonts.js";

// Keep Scratch's textarea (caret and selection) aligned with the editable Paper text.
export default function hookTextTool(addon, paper) {
  const tools = new WeakMap();
  let lastAlignment;

  const clearOverlay = (tool) => {
    const style = tool?.element?.style;
    if (!style) return;
    style.removeProperty("text-align");
    style.removeProperty("translate");
    style.removeProperty("font-weight");
  };

  const prepare = (tool, text, justification = text.justification) => {
    if (!tools.has(tool)) {
      const state = {};
      tools.set(tool, state);
      const resizeGuide = tool.resizeGuide;
      tool.resizeGuide = function () {
        const styled = !addon.self.disabled && this.textBox === state.text && this.mode === "TEXT_EDIT_MODE";
        // beginTextEdit resets justification before its first call to resizeGuide.
        if (styled) this.textBox.justification = state.justification;
        resizeGuide.call(this);
        if (styled) {
          const { style } = this.element;
          style.textAlign = state.justification;
          // Match Scratch's transform origin to the text anchor, including in RTL layouts.
          const inlineOffset = this.rtl ? Number.parseFloat(style.width) : 0;
          style.translate = `${this.textBox.internalBounds.x + inlineOffset}px`;
          style.fontWeight = this.textBox.fontWeight;
          style.lineHeight = this.textBox.leading / this.textBox.fontSize;
          this.calculateMatrix(paper.view.matrix);
        }
      };
    }
    Object.assign(tools.get(tool), { text, justification });
    lastAlignment = justification;
  };

  addon.tab.redux.addEventListener("statechanged", ({ detail: { action } }) => {
    if (action.type !== "scratch-paint/text-tool/CHANGE_TEXT_EDIT_TARGET") return;
    const tool = paper.tool;
    if (!action.textEditTargetId) {
      clearOverlay(tool);
    } else if (!addon.self.disabled && !tool?.isBitmap && tool?.textBox?.id === action.textEditTargetId) {
      // Scratch dispatches the target inside beginTextEdit, before changing its alignment.
      const text = tool.textBox;
      const font = fontFor(text.fontFamily);
      // Scratch dispatches with empty content when creating a new PointText.
      const alignment = text.content ? text.justification : lastAlignment ?? (tool.rtl ? "right" : "left");
      prepare(tool, text, alignment);
      if (font) {
        // Scratch resets its font dropdown when a new Text tool activates with a custom font selected.
        queueMicrotask(() => {
          if (paper.tool !== tool || tool.textBox !== text || tool.mode !== "TEXT_EDIT_MODE") return;
          text.fontFamily = font.name;
          tool.changeFont(font.name);
          tool.resizeGuide();
        });
      }
    }
  });

  return {
    refresh(tool, text) {
      prepare(tool, text);
      if (tool.mode === "TEXT_EDIT_MODE") {
        tool.resizeGuide();
      } else {
        tool.setSelectedItems();
      }
    },
    clearOverlay,
  };
}

export function setAlignment(text, justification) {
  const left = text.internalBounds.left;
  text.justification = justification;
  // Move the anchor in the text's own coordinates to keep its position, even after rotation or scaling.
  text.matrix.translate(left - text.internalBounds.left, 0);
}
