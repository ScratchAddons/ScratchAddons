const fonts = new Map();
const coordinates = {
  M: ["x", "y"],
  L: ["x", "y"],
  Q: ["x1", "y1", "x", "y"],
  C: ["x1", "y1", "x2", "y2", "x", "y"],
  Z: [],
};

/** Load and cache a font only when requested. Failed requests can be retried. */
export function loadOutlineFont(url) {
  if (!fonts.has(url)) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    const pending = Promise.all([
      import("../../thirdparty/cs/opentype-2.0.0.min.mjs"),
      fetch(url, { credentials: "omit", signal: controller.signal }),
    ])
      .then(async ([{ parse }, response]) => {
        if (!response.ok) throw new Error(`Font download failed (${response.status})`);
        const bytes = await response.arrayBuffer();
        return { font: parse(bytes), bytes };
      })
      .catch((error) => {
        fonts.delete(url);
        throw error;
      })
      .finally(() => clearTimeout(timeout));
    fonts.set(url, pending);
  }
  return fonts.get(url);
}

/** Lay out the text in its own coordinates, with the first baseline at y = 0. */
export function getFontOutline(font, { content, fontSize, leading, justification }) {
  const lines = content.normalize("NFC").split("\n");
  const options = { drawLayers: false, drawSVG: false };
  let outline;
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    if ([...line].some((character) => character.trim() && !font.charToGlyphIndex(character))) {
      throw new Error("The font is missing a glyph");
    }
    const advance = justification === "left" ? 0 : font.getAdvanceWidth(line, fontSize, options);
    const x = justification === "right" ? -advance : justification === "center" ? -advance / 2 : 0;
    const path = font.getPath(line, x, index * leading, fontSize, options);
    if (outline) outline.extend(path);
    else outline = path;
  }
  if (!outline?.commands.length) throw new Error("The text has no visible glyphs");

  // Use the coordinates directly. OpenType.js 2.0's SVG formatter can emit NaN for values such as 9.000000000000002.
  return outline.commands
    .map((command) => {
      const values = coordinates[command.type].map((key) => {
        const value = command[key];
        if (!Number.isFinite(value)) throw new Error("The font returned an invalid outline coordinate");
        return Number(value.toFixed(3));
      });
      return command.type + values.join(" ");
    })
    .join("");
}
