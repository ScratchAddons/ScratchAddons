// @vitest-environment jsdom

import { afterEach, expect, test, vi } from "vitest";
import { prepareFont } from "../../addons/paint-text-style/google-fonts.js";
import createFontWeightControl from "../../addons/paint-text-style/font-weight.js";

vi.mock("../../addons/paint-text-style/google-fonts.js", async (importOriginal) => ({
  ...(await importOriginal()),
  prepareFont: vi.fn(),
}));

afterEach(() => document.body.replaceChildren());

test("one-click Bold shows a download error and retries on the next click", async () => {
  const family = { name: "Example Font" };
  const regular = { name: "Example Regular", family, style: "regular" };
  const bold = { name: "Example Bold", family, style: "700" };
  family.faces = new Map([
    [regular.style, regular],
    [bold.style, bold],
  ]);
  const text = { content: "High score", fontFamily: regular.name };
  const tool = {};
  const applyFont = vi.fn();
  const button = document.createElement("button");
  button.append(document.createElement("span"));
  prepareFont.mockResolvedValueOnce("google-load-error").mockResolvedValueOnce("");

  const control = createFontWeightControl({
    msg: (key) => key,
    button,
    getText: () => text,
    getTool: () => tool,
    applyFont,
    applyBold: vi.fn(),
    beforeClick: vi.fn(),
  });
  document.body.append(control.element);
  control.update(text, regular, false);
  const popup = control.element.querySelector(".sa-text-style-weight-popup");
  const status = popup.querySelector("[role=status]");

  button.click();
  await vi.waitFor(() => expect(status.textContent).toBe("google-load-error"));
  expect(popup.hidden).toBe(false);
  expect(popup.querySelector("[role=menu]").hidden).toBe(true);
  expect(applyFont).not.toHaveBeenCalled();

  button.click();
  await vi.waitFor(() => expect(applyFont).toHaveBeenCalledExactlyOnceWith(text, bold));
  expect(popup.hidden).toBe(true);
});
