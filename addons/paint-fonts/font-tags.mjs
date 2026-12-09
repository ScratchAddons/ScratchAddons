const definitions = {
  pixel: { paths: ["/Theme/Pixel"], picks: ["Pixelify Sans", "Press Start 2P", "Silkscreen", "VT323"] },
  handwritten: {
    paths: ["/Script/Handwritten"],
    category: "handwriting",
    picks: ["Delicious Handrawn", "Patrick Hand", "Caveat"],
  },
  rounded: { paths: ["/Sans/Rounded"], min: 40 },
  playful: { paths: ["/Expressive/Playful"], min: 60 },
  retro: { paths: ["/Expressive/Vintage"], min: 60 },
  futuristic: { paths: ["/Expressive/Futuristic", "/Theme/Techno"], min: 55 },
  serif: { category: "serif" },
  "sans-serif": { category: "sans-serif" },
  chunky: { paths: ["/Theme/Blobby"], min: 65, picks: ["Titan One", "Lilita One", "Bowlby One SC", "Rubik Mono One"] },
  script: { paths: ["/Script/Formal", "/Script/Upright Script", "/Script/Informal"], min: 40 },
  monospace: { paths: ["/Monospace/Monospace"], category: "monospace" },
  cute: { paths: ["/Expressive/Cute"], min: 60 },
  spooky: { paths: ["/Seasonal/Halloween"], min: 60 },
  brush: { paths: ["/Theme/Brush"] },
  stencil: { paths: ["/Theme/Stencil"] },
  blackletter: { paths: ["/Theme/Blackletter"] },
  "art-deco": { paths: ["/Theme/Art Deco"] },
  distressed: { paths: ["/Theme/Distressed"] },
};

export const fontTags = Object.keys(definitions);

/** Rank Google tags by their supplied weight. Catalogue categories and a few known gaps provide fallbacks. */
export function getFontTags(name, category, scores) {
  const tags = {};
  for (const [tag, { paths = [], min = 1, picks, category: match }] of Object.entries(definitions)) {
    let score = Math.max(0, ...paths.map((path) => scores?.get(path) || 0));
    if (picks?.includes(name) || (match && match === category)) {
      score = Math.max(score, 80);
    }
    if (score >= min) tags[tag] = score;
  }
  return tags;
}
