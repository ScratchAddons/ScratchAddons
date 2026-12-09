import assert from "node:assert/strict";
import { test } from "vitest";
import { findFontResults } from "../../addons/paint-text-style/font-search.js";

const options = {
  selectedTags: [],
  tagLabels: [["sans-serif", "Sans serif"]],
  compareNames: new Intl.Collator("en").compare,
};
const font = (name, tags = {}) => ({ name, tags });

test("name search uses ordered word prefixes and ranks an exact specimen URL first", () => {
  const exact = font("Noto Sans JP");
  const longer = font("Noto Sans JP Display");
  const differentOrder = font("Sans Noto JP");
  const families = [longer, differentOrder, exact];
  assert.deepEqual(findFontResults(families, "no sa j", options).families, [longer, exact]);
  assert.deepEqual(findFontResults(families, "oto sa j", options).families, []);
  assert.deepEqual(findFontResults(families, "https://fonts.google.com/specimen/Noto+Sans+JP", options).families, [
    exact,
    longer,
  ]);
  assert.equal(findFontResults(families, " ", options), null);
});

test("typed tag labels match tagged fonts after direct name matches", () => {
  const tagged = font("Inter", { "sans-serif": 100 });
  const exact = font("Sans Serif");
  assert.deepEqual(findFontResults([tagged, exact], "sans serif", options).families, [exact, tagged]);
});

test("selected tags combine their scores and only show suggestions for varied scores", () => {
  const best = font("Bold Hand", { bold: 100, handwritten: 80 });
  const alphabetical = font("A Hand", { bold: 80, handwritten: 80 });
  const tied = font("B Hand", { bold: 80, handwritten: 80 });
  const lower = font("Lower Hand", { bold: 70, handwritten: 80 });
  const excluded = font("Just Bold", { bold: 100 });
  const families = [excluded, tied, best, lower, alphabetical];
  assert.deepEqual(findFontResults(families, "", { ...options, selectedTags: ["bold", "handwritten"] }), {
    families: [best, alphabetical, tied, lower],
    suggestedCount: 3,
  });
  assert.equal(findFontResults(families, "", { ...options, selectedTags: ["handwritten"] }).suggestedCount, 0);
});

test("similar fonts rank by tag overlap and use their own name query", () => {
  const reference = font("Reference", { playful: 100 });
  const focused = font("Focused Hand", { playful: 40 });
  const mixed = font("Mixed Brush", { playful: 100, brush: 100 });
  const unrelated = font("Unrelated Brush", { brush: 100 });
  const families = [reference, mixed, unrelated, focused];
  const similarOptions = { ...options, similarTo: reference, selectedTags: ["brush"] };
  assert.deepEqual(findFontResults(families, "", similarOptions).families, [focused, mixed]);
  assert.deepEqual(findFontResults(families, "bru", similarOptions).families, [mixed]);
});
