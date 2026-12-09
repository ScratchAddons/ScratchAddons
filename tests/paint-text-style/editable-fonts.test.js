import { expect, test, vi } from "vitest";
import hookEditableFonts, { clearSavedFont, hasSavedFont } from "../../addons/paint-text-style/editable-fonts.js";
import { loadFont, savedFont } from "../../addons/paint-text-style/google-fonts.js";

vi.mock("../../addons/paint-text-style/google-fonts.js", () => ({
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
