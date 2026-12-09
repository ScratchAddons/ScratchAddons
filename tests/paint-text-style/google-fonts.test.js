import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { fontFor, prepareFont, scratchFontFor } from "../../addons/paint-text-style/google-fonts.js";
import { getFontOutline, loadOutlineFont } from "../../libraries/common/cs/font-outlines.js";

vi.mock("../../libraries/common/cs/font-outlines.js", () => ({
  getFontOutline: vi.fn(),
  loadOutlineFont: vi.fn(),
}));

const text = { content: "High score", fontSize: 24, leading: 28, justification: "left", fontWeight: "bold" };
const isCurrent = () => true;

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("document", { fonts: { add: vi.fn() } });
  vi.stubGlobal(
    "FontFace",
    class {
      async load() {
        return this;
      }
    }
  );
});

afterEach(() => vi.unstubAllGlobals());

test("recognizes the current and legacy Scratch Japanese font names", () => {
  const current =
    '"ヒラギノ角ゴ Pro W3", "Hiragino Kaku Gothic Pro", Osaka, "メイリオ", Meiryo, "ＭＳ Ｐゴシック", "MS PGothic"';
  const legacy = current.replace(", Meiryo", "");
  expect(scratchFontFor(current).family.name).toBe("日本語");
  expect(scratchFontFor(legacy)).toBe(scratchFontFor(current));
});

test("checking a family uses Regular and checking a legacy Bold toggle uses the bold file", async () => {
  const font = fontFor("Atkinson Hyperlegible");
  const regular = {};
  const bold = {};
  loadOutlineFont.mockResolvedValueOnce({ font: regular }).mockResolvedValueOnce({ font: bold });

  expect(await prepareFont(font, text, isCurrent)).toBe("");
  expect(loadOutlineFont.mock.calls[0][0]).toMatch(/\/AtkinsonHyperlegible-Regular\.ttf$/);
  expect(getFontOutline).toHaveBeenLastCalledWith(regular, text);

  expect(await prepareFont(font, text, isCurrent, "bold")).toBe("");
  expect(loadOutlineFont.mock.calls[1][0]).toMatch(/\/AtkinsonHyperlegible-Bold\.ttf$/);
  expect(getFontOutline).toHaveBeenLastCalledWith(bold, text);
});

test("reports download and outline failures separately so the UI can distinguish them", async () => {
  const font = fontFor("Silkscreen");
  loadOutlineFont.mockRejectedValueOnce(new Error("Download failed")).mockResolvedValueOnce({ font: {} });
  getFontOutline.mockImplementation(() => {
    throw new Error("Missing glyph");
  });

  expect(await prepareFont(font, text, isCurrent)).toBe("google-load-error");
  expect(getFontOutline).not.toHaveBeenCalled();
  expect(await prepareFont(font, text, isCurrent)).toBe("google-outline-error");
});

test("skips outline work when a font finishes loading after its choice is obsolete", async () => {
  const font = fontFor("Lobster");
  loadOutlineFont.mockResolvedValue({ font: {} });
  expect(await prepareFont(font, text, () => false)).toBe("");
  expect(getFontOutline).not.toHaveBeenCalled();
});
