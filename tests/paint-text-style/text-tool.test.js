// @vitest-environment jsdom

import { expect, test, vi } from "vitest";
import hookTextTool, { setAlignment } from "../../addons/paint-text-style/text-tool.js";

const leftByAlignment = { left: 0, center: -50, right: -100 };

function makeText(justification, content = "High score") {
  return {
    id: 1,
    justification,
    content,
    fontFamily: "Sans Serif",
    fontWeight: "normal",
    leading: 46,
    fontSize: 40,
    get internalBounds() {
      const x = leftByAlignment[this.justification];
      return { x, left: x };
    },
    matrix: { translate: vi.fn() },
  };
}

function startEdit(text, rtl) {
  const element = document.createElement("textarea");
  const tool = {
    textBox: text,
    rtl,
    element,
    mode: "TEXT_EDIT_MODE",
    resizeGuide() {
      element.style.width = "101px";
    },
    calculateMatrix: vi.fn(),
  };
  const redux = new EventTarget();
  const textTool = hookTextTool({ self: { disabled: false }, tab: { redux } }, { tool, view: { matrix: {} } });
  function edit(item) {
    tool.textBox = item;
    redux.dispatchEvent(
      new CustomEvent("statechanged", {
        detail: { action: { type: "scratch-paint/text-tool/CHANGE_TEXT_EDIT_TARGET", textEditTargetId: item.id } },
      })
    );
    // Scratch briefly applies the locale default when starting to edit a text item.
    item.justification = rtl ? "right" : "left";
    tool.resizeGuide();
  }
  edit(text);
  return { element, edit, tool, textTool };
}

test.each([
  ["right", false, "-100px"],
  ["center", false, "-50px"],
  ["left", true, "101px"],
])(
  "opening an existing %s-aligned text item preserves its alignment and positions its textarea",
  (justification, rtl, offset) => {
    const text = makeText(justification);
    const { element } = startEdit(text, rtl);
    expect(text.justification).toBe(justification);
    expect(element.style.textAlign).toBe(justification);
    expect(element.style.translate).toBe(offset);
    expect(text.matrix.translate).not.toHaveBeenCalled();
  }
);

test("new RTL text uses Scratch's right-aligned default", () => {
  const text = makeText("left", "");
  const { element } = startEdit(text, true);
  expect(text.justification).toBe("right");
  expect(element.style.textAlign).toBe("right");
});

test("new text inherits the last alignment, while existing text opens with its own alignment", () => {
  const first = makeText("left");
  const { edit, tool, textTool } = startEdit(first, false);
  setAlignment(first, "right");
  textTool.refresh(tool, first);

  const next = makeText("left", "");
  edit(next);
  expect(next.justification).toBe("right");

  const existing = makeText("center");
  edit(existing);
  expect(existing.justification).toBe("center");
});

test("changing the alignment compensates for the movement of the text anchor", () => {
  const text = makeText("center");
  setAlignment(text, "right");
  expect(text.justification).toBe("right");
  expect(text.matrix.translate).toHaveBeenCalledExactlyOnceWith(50, 0);
});
