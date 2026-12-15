const tagSuggestionLimit = 3;

function searchName(value) {
  let query = value.trim();
  if (query.startsWith("https://fonts.google.com/specimen/")) {
    try {
      query = decodeURIComponent(new URL(query).pathname.split("/")[2]).replace(/\+/g, " ");
    } catch {
      // A partially typed URL is still an ordinary search term.
    }
  }
  return query.toLowerCase().replace(/\s+/g, " ").trim();
}

function words(name) {
  return name.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) || [];
}

function matchesFontName(name, terms) {
  let matched = 0;
  for (const word of words(name)) {
    if (!word.startsWith(terms[matched])) continue;
    matched++;
    if (matched === terms.length) return true;
  }
  return false;
}

function findSimilarFonts(families, reference, terms) {
  const referenceTags = Object.entries(reference.tags);
  return families
    .filter((family) => family.name !== reference.name && (!terms.length || matchesFontName(family.name, terms)))
    .map((family) => {
      const score = referenceTags.reduce((sum, [tag, weight]) => sum + weight * (family.tags[tag] || 0), 0);
      // The reference's length is constant, so only normalize by the candidate's tag weights.
      return [family, score / (Math.hypot(...Object.values(family.tags)) || 1)];
    })
    .filter(([, score]) => score > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([family]) => family);
}

/** Rank matching families, or return null so the picker can show its default sections. */
export function findFontResults(families, value, { selectedTags, tagLabels, compareNames, similarTo }) {
  const query = searchName(value);
  const terms = words(query);
  if (similarTo) return { families: findSimilarFonts(families, similarTo, terms), suggestedCount: 0 };
  if (!terms.length && !selectedTags.length) return null;

  const byTag = selectedTags.length > 0 && !terms.length;
  const queryWords = terms.join(" ");
  const typedTags = tagLabels.flatMap(([id, label]) => (words(label).join(" ") === queryWords ? [id] : []));
  const ranked = families
    .flatMap((family) => {
      if (selectedTags.some((tag) => !family.tags[tag])) return [];
      const weight = typedTags.reduce((score, id) => Math.max(score, family.tags[id] || 0), 0);
      const nameMatch = terms.length && matchesFontName(family.name, terms);
      if (terms.length && !nameMatch && !weight) return [];
      const tagRank = selectedTags.reduce((sum, tag) => sum + family.tags[tag], 0);
      return [{ family, exact: family.name.toLowerCase() === query, nameMatch, rank: weight + tagRank }];
    })
    .sort(
      (a, b) =>
        b.exact - a.exact ||
        b.nameMatch - a.nameMatch ||
        b.rank - a.rank ||
        (byTag ? compareNames(a.family.name, b.family.name) : 0)
    );

  // Some broad tags have one shared category score, so skip suggestions when every match ties.
  const suggestedCount =
    byTag && ranked.length > tagSuggestionLimit && ranked[0].rank > ranked.at(-1).rank ? tagSuggestionLimit : 0;
  return { families: ranked.map(({ family }) => family), suggestedCount };
}
