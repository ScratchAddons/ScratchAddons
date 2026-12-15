import { expect, test, vi } from "vitest";
import hookEditableFonts, { clearSavedFont, hasSavedFont } from "../../addons/paint-fonts/editable-fonts.js";
import { fontFor, getOutline, loadFont, savedFont } from "../../addons/paint-fonts/google-fonts.js";

vi.mock("../../addons/paint-fonts/google-fonts.js", () => ({
  fontFor: vi.fn(),
  getOutline: vi.fn(),
  loadFont: vi.fn(),
  savedFont: vi.fn(),
}));

async function startRestore() {
  class PointText {
    isInserted() {
      return true;
    }
  }
  const data = {
    face: "/s/bangers/v25/example.ttf",
    family: "Bangers",
    style: "regular",
    content: "高分",
    fontSize: 24,
    leading: 28,
    justification: "left",
  };
  const text = Object.assign(new PointText(), {
    data: { saGoogleFont: data },
    content: data.content,
    fontFamily: "Sans Serif",
  });
  const layer = { data: { isPaintingLayer: true }, getItems: ({ match }) => [text].filter(match) };
  const paper = { PointText, Project: class {}, project: { layers: [layer] } };
  const addon = { self: new EventTarget(), tab: { redux: new EventTarget() } };
  const font = { name: "SA Google Bangers" };
  let finish;
  const loaded = new Promise((resolve) => {
    finish = resolve;
  });
  savedFont.mockResolvedValueOnce(font);
  loadFont.mockReturnValueOnce(loaded);

  hookEditableFonts({ addon, paper, clearPreview: vi.fn() });
  await vi.waitFor(() => expect(loadFont).toHaveBeenLastCalledWith(font, data));
  return {
    text,
    font,
    async finishLoading() {
      finish();
      await loaded;
    },
  };
}

test("restores an editable fallback when its saved font finishes loading", async () => {
  const { text, font, finishLoading } = await startRestore();
  await finishLoading();
  expect(text.fontFamily).toBe(font.name);
  expect(hasSavedFont(text)).toBe(false);
});

test("a pending restore does not replace a newly chosen font", async () => {
  const { text, finishLoading } = await startRestore();
  clearSavedFont(text);
  text.fontFamily = "Serif";
  await finishLoading();
  expect(text.fontFamily).toBe("Serif");
  expect(hasSavedFont(text)).toBe(false);
});

test("a layered label uses the same glyphs for drawing and export without a second single-path conversion", () => {
  let exportsAsString = true;
  const key = Symbol.for("scratch-addons.paint-fonts");
  const font = { family: { name: "Lobster" }, file: "lobster.ttf", style: "regular" };
  fontFor.mockReturnValue(font);
  getOutline.mockReturnValue("M0 0L10 0Z");
  class PointText {}
  const label = Object.assign(new PointText(), { content: "Hi", fontFamily: "Lobster", hasStroke: () => false });
  const node = { getAttribute: () => '{"other":1}' };
  const svg = {};
  class Project {
    activeLayer = { data: { isPaintingLayer: true }, getItem: () => label };
    exportSVG(options) {
      expect(options.asString).toBe(false);
      expect(options[key]).toBe(exportsAsString);
      options.onExport(label, node, options);
      return svg;
    }
  }
  const paper = { PointText, Project };
  const addon = { self: new EventTarget(), tab: { redux: new EventTarget() } };
  const hooks = (PointText[key] = { draw: vi.fn(() => true), exportLabel: vi.fn(() => true) });
  const serializeToString = vi.fn(() => "<svg/>");
  vi.stubGlobal(
    "XMLSerializer",
    class {
      serializeToString = serializeToString;
    }
  );
  try {
    hookEditableFonts({ addon, paper, clearPreview: vi.fn() });
    label._draw({}, {}, {});
    expect(hooks.draw.mock.contexts).toEqual([label]);
    expect(new Project().exportSVG({ bounds: "content", asString: true })).toBe("<svg/>");
    expect(hooks.exportLabel).toHaveBeenCalledWith(
      svg,
      node,
      label,
      { other: 1, saGoogleFont: expect.objectContaining({ content: "Hi", face: font.file }) },
      hooks.glyphs(label).pathData
    );
    exportsAsString = false;
    const onExport = vi.fn();
    expect(new Project().exportSVG({ bounds: "content", onExport })).toBe(svg);
    expect(onExport).toHaveBeenCalledWith(label, node, expect.anything());
    expect(hooks.exportLabel).toHaveBeenCalledTimes(2);
    expect(getOutline).toHaveBeenCalledTimes(1);
    expect(serializeToString).toHaveBeenCalledTimes(1);
    expect(serializeToString).toHaveBeenCalledWith(svg);
  } finally {
    vi.unstubAllGlobals();
    fontFor.mockReset();
    getOutline.mockReset();
  }
});
