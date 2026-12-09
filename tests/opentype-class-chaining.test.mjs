import assert from "node:assert/strict";
import test from "node:test";
import { Font, Glyph, Path } from "../libraries/thirdparty/cs/opentype-2.0.0.min.mjs";

const coverage = { format: 2, ranges: [{ start: 1, end: 1, index: 0 }] };
const lookBehindX = { format: 2, ranges: [{ start: 5, end: 5, classId: 1 }] };
const lookAheadB = { format: 1, startGlyph: 2, classes: [2] };
const rule = {
  backtrack: [1],
  input: [],
  lookahead: [2],
  lookupRecords: [{ sequenceIndex: 0, lookupListIndex: 1 }],
};

function createFont() {
  const names = [".notdef", "a", "b", "c", "a.alt", "x", "\u0301", "\u0300"];
  const glyphs = names.map(
    (name, index) =>
      new Glyph({
        name,
        unicode: name.length === 1 ? name.codePointAt(0) : undefined,
        index,
        advanceWidth: 400,
        path: new Path(),
      })
  );
  const font = new Font({
    familyName: "Class context test",
    styleName: "Regular",
    unitsPerEm: 1000,
    ascender: 800,
    descender: -200,
    glyphs,
  });
  font.tables.gsub = {
    scripts: [
      { tag: "DFLT", script: { defaultLangSys: { reqFeatureIndex: 0xffff, featureIndexes: [0] }, langSysRecords: [] } },
    ],
    features: [{ tag: "ccmp", feature: { lookupListIndexes: [0] } }],
    lookups: [
      {
        lookupType: 6,
        lookupFlag: 0,
        subtables: [
          {
            substFormat: 2,
            coverage,
            backtrackClassDef: lookBehindX,
            inputClassDef: { format: 1, startGlyph: 1, classes: [1] },
            lookaheadClassDef: lookAheadB,
            chainClassSet: [null, [rule]],
          },
        ],
      },
      { lookupType: 1, lookupFlag: 0, subtables: [{ substFormat: 1, coverage, deltaGlyphId: 3 }] },
    ],
  };
  return font;
}

const glyphNames = (font, text) => font.stringToGlyphs(text).map((glyph) => glyph.name);

test("class-based chaining changes a glyph only when both surrounding classes match", () => {
  const font = createFont();
  assert.deepEqual(glyphNames(font, "xab"), ["x", "a.alt", "b"]);
  assert.deepEqual(glyphNames(font, "ab"), ["a", "b"]);
  assert.deepEqual(glyphNames(font, "xac"), ["x", "a", "c"]);
});

test("an earlier matching no-op class rule blocks later subtables", () => {
  const font = createFont();
  const lookup = font.tables.gsub.lookups[0];
  lookup.subtables.unshift({ ...lookup.subtables[0], chainClassSet: [null, [{ ...rule, lookupRecords: [] }]] });
  assert.deepEqual(glyphNames(font, "xab"), ["x", "a", "b"]);
});

test("an unused multiple substitution stays harmless, and a matching one fails cleanly", () => {
  const font = createFont();
  font.tables.gsub.lookups[1] = {
    lookupType: 2,
    lookupFlag: 0,
    subtables: [{ substFormat: 1, coverage, sequences: [[4, 3]] }],
  };
  assert.deepEqual(glyphNames(font, "ac"), ["a", "c"]);
  assert.throws(() => glyphNames(font, "xab"), /Unsupported nested OpenType lookup/);
});

test("class chaining skips marks outside the filtering set and leaves them in the output", () => {
  const font = createFont();
  const [chain, replacement] = font.tables.gsub.lookups;
  chain.lookupFlag = replacement.lookupFlag = 0x0010;
  chain.markFilteringSet = replacement.markFilteringSet = 0;
  font.tables.gdef = {
    classDef: { format: 1, startGlyph: 6, classes: [3, 3] },
    markGlyphSets: [{ format: 1, glyphs: [7] }],
  };
  assert.deepEqual(glyphNames(font, "x\u0301a\u0301b"), ["x", "\u0301", "a.alt", "\u0301", "b"]);
  assert.deepEqual(glyphNames(font, "xa\u0300b"), ["x", "a", "\u0300", "b"]);
});

test("glyph-based chaining checks the whole context before substituting or rejecting a rule", () => {
  const font = createFont();
  const [chain, replacement] = font.tables.gsub.lookups;
  const glyphRule = { ...rule, backtrack: [5], input: [2], lookahead: [3] };
  chain.lookupFlag = replacement.lookupFlag = 0x0008;
  chain.subtables = [{ substFormat: 1, coverage, chainRuleSets: [[glyphRule]] }];
  font.tables.gdef = { classDef: { format: 1, startGlyph: 6, classes: [3, 3] } };
  assert.deepEqual(glyphNames(font, "x\u0301ab\u0301c"), ["x", "\u0301", "a.alt", "b", "\u0301", "c"]);
  glyphRule.lookupRecords = [{ sequenceIndex: 1, lookupListIndex: 1 }];
  assert.deepEqual(glyphNames(font, "xac"), ["x", "a", "c"]);
  assert.throws(() => glyphNames(font, "xabc"), /Unsupported OpenType chained substitution at a later glyph/);
});
