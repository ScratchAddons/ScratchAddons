import { getFontOutline, loadOutlineFont } from "../../libraries/common/cs/font-outlines.js";

// Pin the exact faces tested for outlines. No font bytes are bundled or saved in projects.
const source = "https://raw.githubusercontent.com/google/fonts/1179807583d55291a13604e30b6affd988d08bb4/ofl/";
const legacyFonts = [
  [
    "Atkinson Hyperlegible",
    "atkinsonhyperlegible/AtkinsonHyperlegible-Regular.ttf",
    "atkinsonhyperlegible/AtkinsonHyperlegible-Bold.ttf",
  ],
  ["Abril Fatface", "abrilfatface/AbrilFatface-Regular.ttf"],
  ["Bowlby One SC", "bowlbyonesc/BowlbyOneSC-Regular.ttf"],
  ["Germania One", "germaniaone/GermaniaOne-Regular.ttf"],
  ["Lobster", "lobster/Lobster-Regular.ttf"],
  ["Passion One", "passionone/PassionOne-Regular.ttf", "passionone/PassionOne-Bold.ttf"],
  ["Patrick Hand", "patrickhand/PatrickHand-Regular.ttf"],
  ["Press Start 2P", "pressstart2p/PressStart2P-Regular.ttf"],
  ["Righteous", "righteous/Righteous-Regular.ttf"],
  ["Rubik Mono One", "rubikmonoone/RubikMonoOne-Regular.ttf"],
  ["Silkscreen", "silkscreen/Silkscreen-Regular.ttf", "silkscreen/Silkscreen-Bold.ttf"],
  ["Spicy Rice", "spicyrice/SpicyRice-Regular.ttf"],
  ["Titan One", "titanone/TitanOne-Regular.ttf"],
  ["VT323", "vt323/VT323-Regular.ttf"],
].map(([name, file, bold]) => ({ name, file, bold, family: { name }, style: "regular" }));

const googleOrigin = "https://fonts.gstatic.com";
const fontByName = new Map(legacyFonts.map((font) => [font.name, font]));
const fontByFile = new Map(legacyFonts.map((font) => [font.file, font]));
const loaded = new Map();
const pending = new Map();
const menuNames = new Map();
let catalogue;

const weightNames = {
  100: "thin",
  200: "extra-light",
  300: "light",
  400: "regular",
  500: "medium",
  600: "semibold",
  700: "bold",
  800: "extra-bold",
  900: "black",
};

export function weightLabelFor(font, msg) {
  return msg("font-weight-" + weightNames[parseInt(font.style, 10) || 400]);
}

export function styleLabelFor(font, msg) {
  if (font.style === "italic") return msg("font-italic");
  const weight = weightLabelFor(font, msg);
  return font.style.endsWith("italic") ? msg("font-weight-italic", { weight }) : weight;
}

function registerFace(family, style, file) {
  // Separate aliases let Paper edit italic and named weights as ordinary PointText.
  const name = "SA Google " + file.replace(/[^a-zA-Z0-9_-]/g, "_");
  const font = { name, file, family, style };
  fontByName.set(name, font);
  fontByFile.set(file, font);
  return font;
}

const japaneseFont =
  '"ヒラギノ角ゴ Pro W3", "Hiragino Kaku Gothic Pro", Osaka, "メイリオ", Meiryo, "ＭＳ Ｐゴシック", "MS PGothic"';
const legacyJapaneseFont = japaneseFont.replace(", Meiryo", "");

export const scratchFamilies = [
  ["Sans Serif", "Sans Serif", { "sans-serif": 100 }],
  ["Serif", "Serif", { serif: 100 }],
  ["Handwriting", "Handwriting", { handwritten: 100 }],
  ["Marker", "Marker", { handwritten: 80 }],
  ["Curly", "Curly", { playful: 100 }],
  ["Pixel", "Pixel", { pixel: 100 }],
  ['"Microsoft YaHei", "微软雅黑", STXihei, "华文细黑"', "中文"],
  [japaneseFont, "日本語"],
  ["Malgun Gothic", "한국어"],
].map(([name, label = name, tags = {}]) => {
  const family = { name: label, native: true, tags };
  family.defaultFace = { name, family, style: "regular" };
  return family;
});

export function scratchFontFor(name) {
  // Scratch added Meiryo to the Japanese stack. Older costumes can still have the previous name.
  const fontName = name === legacyJapaneseFont ? japaneseFont : name;
  return scratchFamilies.find(({ name, defaultFace }) => name === fontName || defaultFace.name === fontName)
    ?.defaultFace;
}

export function loadCatalogue() {
  catalogue ??= import("./font-catalogue-data.js")
    .then(({ default: entries }) => {
      const families = entries.map(([name, prefix, menu, faces, tags, colorFont = false]) => {
        const fullPath = (path) => (path.startsWith("/") ? path : prefix + path);
        const family = { name, menu: menu && fullPath(menu), faces: new Map(), tags, colorFont };
        const ordered = [...faces].sort(
          ([a], [b]) =>
            Number(a.includes("italic")) - Number(b.includes("italic")) ||
            (parseInt(a, 10) || 400) - (parseInt(b, 10) || 400)
        );
        for (const [style, path] of ordered) {
          family.faces.set(style, registerFace(family, style, fullPath(path)));
        }
        family.defaultFace = family.faces.get("regular") || family.faces.values().next().value;
        return family;
      });
      const featured = new Set(legacyFonts.map(({ family }) => family.name));
      return [
        ...families.filter((family) => featured.has(family.name)),
        ...families.filter((family) => !featured.has(family.name)),
      ];
    })
    .catch((error) => {
      catalogue = null;
      throw error;
    });
  return catalogue;
}

export function fontFor(nameOrFile) {
  return fontByName.get(nameOrFile) || fontByFile.get(nameOrFile);
}

export async function savedFont({ face, family: familyName, style }) {
  const existing = fontFor(face);
  if (existing) return existing;
  const folder = /^\/s\/([a-z0-9]+)\/v\d+\/[\w-]+\.ttf$/.exec(face)?.[1];
  if (!folder) return null;
  const families = await loadCatalogue();
  // Restore an older Google version only within the same catalogue family's CDN directory.
  const family = families.find(
    (family) => family.name === familyName && family.defaultFace.file.split("/")[2] === folder
  );
  return fontFor(face) || (family?.faces.has(style) ? registerFace(family, style, face) : null);
}

export function isBold(text) {
  return ["bold", "bolder"].includes(text?.fontWeight) || Number(text?.fontWeight) >= 600;
}

function faceFile(font, text) {
  return (isBold(text) && font.bold) || font.file;
}

export function fontLoaded(font, text) {
  return font.family.native || loaded.has(faceFile(font, text));
}

export function loadFont(font, text) {
  if (font.family.native) return Promise.resolve();
  const file = faceFile(font, text);
  if (loaded.has(file)) return Promise.resolve();
  if (!pending.has(file)) {
    const url = file.startsWith("/") ? googleOrigin + file : source + file;
    const weight = file === font.bold ? "bold" : "normal";
    pending.set(
      file,
      loadOutlineFont(url)
        .then(async ({ font: outline, bytes }) => {
          const face = await new FontFace(font.name, bytes, { weight }).load();
          document.fonts.add(face);
          loaded.set(file, outline);
        })
        .finally(() => pending.delete(file))
    );
  }
  return pending.get(file);
}

export function getOutline(font, text, fontWeight = text.fontWeight) {
  return getFontOutline(loaded.get(faceFile(font, { fontWeight })), text);
}

export function fontOutlineError(font, text, fontWeight = "normal") {
  if (font.family.native || !text?.content.trim()) return "";
  try {
    getOutline(font, text, fontWeight);
    return "";
  } catch {
    return "google-outline-error";
  }
}

/** Check the requested face after it loads, provided the editor still needs that choice. */
export async function prepareFont(font, text, isCurrent, fontWeight = "normal") {
  try {
    await loadFont(font, { fontWeight });
  } catch {
    return "google-load-error";
  }
  return isCurrent() ? fontOutlineError(font, text, fontWeight) : "";
}

export function menuName(family) {
  if (family.native) return family.defaultFace.name;
  const loadedFace = [...family.faces.values()].find((font) => fontLoaded(font));
  return loadedFace?.name || menuNames.get(family.menu);
}

export async function loadMenuFont(family) {
  if (!family.menu || menuName(family)) return;
  // The menu subset only contains the family's own name. Use a separate alias so
  // the browser cannot accidentally use it as the costume font.
  const response = await fetch(googleOrigin + family.menu, {
    credentials: "omit",
    signal: AbortSignal.timeout(6000),
  });
  if (!response.ok) throw new Error("Could not load menu font");
  const name = "SA Menu " + family.menu.replace(/[^a-zA-Z0-9_-]/g, "_");
  document.fonts.add(await new FontFace(name, await response.arrayBuffer()).load());
  menuNames.set(family.menu, name);
}
