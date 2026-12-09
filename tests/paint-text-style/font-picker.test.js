// @vitest-environment jsdom

import { afterEach, beforeEach, expect, test, vi } from "vitest";
import messages from "../../addons-l10n/en/paint-text-style.json";
import createFontPicker from "../../addons/paint-text-style/font-picker.js";
import { fontOutlineError, loadCatalogue, prepareFont } from "../../addons/paint-text-style/google-fonts.js";
import LocalizationProvider from "../../libraries/common/cs/l10n.js";

vi.mock("../../addons/paint-text-style/google-fonts.js", async (importOriginal) => ({
  ...(await importOriginal()),
  loadCatalogue: vi.fn(),
  prepareFont: vi.fn(),
  fontOutlineError: vi.fn(),
}));

const family = { name: "Example Font", tags: {} };
const face = { name: "SA Example Font", family, style: "regular" };
family.defaultFace = face;
family.faces = new Map([[face.style, face]]);

beforeEach(() => {
  vi.resetAllMocks();
  loadCatalogue.mockResolvedValue([family]);
  fontOutlineError.mockReturnValue("");
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      disconnect() {}
    }
  );
});

afterEach(() => {
  document.body.replaceChildren();
  localStorage.clear();
  vi.unstubAllGlobals();
});

function openBrowse(msg = (key) => key) {
  const tool = {};
  const text = { content: "High score" };
  const applyFont = vi.fn();
  const picker = createFontPicker({
    msg,
    getTool: () => tool,
    getText: () => text,
    getCurrentFont: () => "Sans Serif",
    getProjectFonts: () => new Set(),
    applyFont,
    previewFont: vi.fn(),
    clearPreview: vi.fn(),
    updateWeight: vi.fn(),
  });
  document.body.append(picker.element);
  picker.update(tool, text);
  picker.element.querySelector(".sa-font-trigger").click();
  picker.element.querySelector(".sa-font-browse").click();
  return { picker, text, applyFont, popup: picker.element.querySelector(".sa-font-popup") };
}

async function chooseFont(msg) {
  const context = openBrowse(msg);
  const row = await vi.waitFor(() => {
    const result = [...context.popup.querySelectorAll(".sa-font-result")].find(
      (item) => item.textContent === family.name
    );
    expect(result).toBeDefined();
    return result;
  });
  row.click();
  return { ...context, row };
}

test("an outside click dismisses a failed font choice without applying it", async () => {
  prepareFont.mockResolvedValue("google-load-error");
  const { picker, applyFont, popup } = await chooseFont();
  await vi.waitFor(() => expect(popup.querySelector("[role=status]").textContent).toBe("google-load-error"));
  expect(picker.applySelection()).toBe(true);
  expect(popup.hidden).toBe(true);
  expect(applyFont).not.toHaveBeenCalled();
});

test("an outside click waits for a pending font choice and then applies it", async () => {
  let finish;
  prepareFont.mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    })
  );
  const { picker, text, applyFont, popup } = await chooseFont();
  expect(picker.applySelection()).toBe(false);
  expect(popup.hidden).toBe(false);
  expect(applyFont).not.toHaveBeenCalled();
  finish("");
  await vi.waitFor(() => expect(applyFont).toHaveBeenCalledExactlyOnceWith(text, face));
  expect(popup.hidden).toBe(true);
});

test("double-clicking a ready row applies the staged font and closes the picker", async () => {
  prepareFont.mockResolvedValue("");
  const { text, applyFont, popup, row } = await chooseFont();
  await vi.waitFor(() => expect(popup.querySelector("[role=status]").textContent).toBe(""));
  expect(popup.hidden).toBe(false);

  row.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 }));
  expect(applyFont).toHaveBeenCalledExactlyOnceWith(text, face);
  expect(popup.hidden).toBe(true);
});

test("double-clicking a loading row waits for its existing request and then applies it", async () => {
  let finish;
  prepareFont.mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    })
  );
  const { text, applyFont, popup, row } = await chooseFont();
  row.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 }));
  expect(popup.hidden).toBe(false);
  expect(prepareFont).toHaveBeenCalledTimes(1);

  finish("");
  await vi.waitFor(() => expect(applyFont).toHaveBeenCalledExactlyOnceWith(text, face));
  expect(popup.hidden).toBe(true);
});

test("the selected font and its style follow the translator's word order", async () => {
  const italicFamily = { ...family, faces: new Map() };
  const italic = { ...face, family: italicFamily, style: "italic" };
  italicFamily.defaultFace = italic;
  italicFamily.faces.set(italic.style, italic);
  loadCatalogue.mockResolvedValue([italicFamily]);
  prepareFont.mockResolvedValue("");
  const l10n = new LocalizationProvider();
  l10n.messages = {
    ...messages,
    "paint-text-style/font-name-with-style": "{style} ({font})",
    "paint-text-style/font-italic": "Cursiva",
  };
  const { picker } = await chooseFont((key, values) => l10n.get(`paint-text-style/${key}`, values));
  const trigger = picker.element.querySelector(".sa-font-trigger");
  expect(trigger.textContent).toBe("Cursiva (Example Font)");
  expect(trigger.title).toBe("Cursiva (Example Font)");
});

test("Browse filters by Spooky and searches font names without hidden tags", async () => {
  loadCatalogue.mockResolvedValue([
    { name: "Creepster", tags: { spooky: 100 } },
    { name: "Ballet", tags: { script: 100 } },
    { name: "Fancy Example", tags: {} },
  ]);
  const l10n = new LocalizationProvider();
  l10n.messages = messages;
  const { picker, popup } = openBrowse((key, values) => l10n.get(`paint-text-style/${key}`, values));
  const buttons = [...popup.querySelectorAll(".sa-font-tag")];
  const labels = buttons.map((button) => button.textContent);
  expect(labels).toContain("Spooky");
  expect(labels).toContain("Script");
  expect(labels).not.toContain("Bold");
  expect(labels).not.toContain("Fancy");

  const resultNames = () => [...popup.querySelectorAll(".sa-font-result")].map((item) => item.textContent);
  const spooky = buttons.find((button) => button.textContent === "Spooky");
  spooky.click();
  await vi.waitFor(() => expect(resultNames()).toEqual(["Creepster"]));
  spooky.click();

  const search = popup.querySelector(".sa-font-search");
  search.value = "Fancy";
  search.dispatchEvent(new Event("input"));
  expect(resultNames()).toEqual(["Fancy Example"]);
  search.value = "Bold";
  search.dispatchEvent(new Event("input"));
  expect(resultNames()).toEqual([]);
  picker.close();
});
