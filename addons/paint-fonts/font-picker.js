import {
  fontFor,
  fontLoaded,
  fontOutlineError,
  loadCatalogue,
  loadMenuFont,
  menuName,
  prepareFont,
  scratchFamilies,
  scratchFontFor,
  styleLabelFor,
} from "./google-fonts.js";
import { findFontResults } from "./font-search.js";
import { fontTags } from "./font-tags.mjs";

const resultLimit = 36;
// Preserve font picker preferences created by earlier builds.
const preferencesKey = "sa-paint-text-style-fonts";
const defaultSuggestions = ["Titan One", "Delicious Handrawn", "Silkscreen"];
const hoverDelay = 450;
const menuDelay = 220;
const menuConcurrency = 3;
const dragDirections = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};

function readPreferences() {
  try {
    const saved = JSON.parse(localStorage.getItem(preferencesKey));
    const position = saved?.popupPosition;
    return {
      recent: Array.isArray(saved?.recent)
        ? saved.recent.filter((entry) => typeof entry?.name === "string").slice(0, 8)
        : [],
      starred: new Set(Array.isArray(saved?.starred) ? saved.starred.filter((name) => typeof name === "string") : []),
      popupPosition: Number.isFinite(position?.left) && Number.isFinite(position?.top) ? position : null,
      popupHeight: Number.isFinite(saved?.popupHeight) && saved.popupHeight > 0 ? saved.popupHeight : null,
    };
  } catch {
    return null;
  }
}

export default function createFontPicker({
  msg,
  getTool,
  getText,
  getCurrentFont,
  getProjectFonts,
  applyFont,
  previewFont,
  clearPreview,
  updateWeight,
}) {
  const button = (text, className) =>
    Object.assign(document.createElement("button"), { type: "button", textContent: text, className });
  const element = document.createElement("div");
  element.className = "sa-font-picker";
  const trigger = button("", "sa-paint-fonts-control sa-font-trigger");
  trigger.setAttribute("aria-expanded", "false");
  trigger.setAttribute("aria-controls", "sa-font-popup");
  const triggerName = document.createElement("span");
  const caret = Object.assign(document.createElement("img"), { alt: "", draggable: false });
  trigger.append(triggerName, caret);

  const popup = document.createElement("div");
  popup.id = "sa-font-popup";
  popup.className = "sa-font-popup";
  popup.hidden = true;
  const search = Object.assign(document.createElement("input"), {
    type: "search",
    className: "sa-font-search",
    autocomplete: "off",
  });
  search.setAttribute("role", "combobox");
  search.setAttribute("aria-autocomplete", "list");
  search.setAttribute("aria-controls", "sa-font-results");
  search.setAttribute("aria-haspopup", "grid");
  search.setAttribute("aria-expanded", "false");
  const searchRow = document.createElement("div");
  searchRow.className = "sa-font-search-row";
  const dragHandle = button("", "sa-font-drag");
  dragHandle.title = msg("font-move");
  dragHandle.setAttribute("aria-label", msg("font-move"));
  const browseToggle = button(msg("font-browse"), "sa-font-action sa-font-browse");
  const filters = document.createElement("div");
  filters.id = "sa-font-filters";
  filters.className = "sa-font-filters";
  filters.hidden = true;
  filters.setAttribute("role", "group");
  filters.setAttribute("aria-label", msg("font-tags"));
  const tagButtons = new Map();
  const alphabetical = new Intl.Collator(document.documentElement.lang || undefined, { sensitivity: "base" });
  const tags = fontTags.map((id) => [id, msg(`font-tag-${id}`)]).sort(([, a], [, b]) => alphabetical.compare(a, b));
  for (const [id, label] of tags) {
    const control = button(label, "sa-font-action sa-font-tag");
    control.setAttribute("aria-pressed", "false");
    control.addEventListener("click", () => toggleTag(id));
    filters.append(control);
    tagButtons.set(id, control);
  }
  const similarHeader = document.createElement("div");
  similarHeader.className = "sa-font-similar-header";
  similarHeader.hidden = true;
  const back = button(msg("font-back-to-results"), "sa-font-action sa-font-back");
  const similarLabel = document.createElement("span");
  similarHeader.append(back, similarLabel);
  searchRow.append(dragHandle, search, browseToggle);
  const header = document.createElement("div");
  header.append(searchRow, filters, similarHeader);
  const resultPane = document.createElement("div");
  resultPane.className = "sa-font-result-pane";
  const discovery = document.createElement("div");
  discovery.className = "sa-font-discovery";
  const discoveryLabel = document.createElement("div");
  const discover = button("", "sa-font-action sa-font-discovery-link");
  discovery.append(discoveryLabel, discover);
  const results = document.createElement("div");
  results.id = "sa-font-results";
  results.className = "sa-font-results";
  results.setAttribute("role", "grid");
  results.setAttribute("aria-label", msg("font-families"));
  browseToggle.setAttribute("aria-controls", `${filters.id} ${results.id}`);
  const more = button(msg("font-more"), "sa-font-action sa-font-more");
  resultPane.append(discovery, results, more);
  const details = document.createElement("div");
  details.className = "sa-font-preview";
  const footerStar = button("", "sa-font-action sa-font-star sa-font-footer-star");
  const specimen = document.createElement("div");
  specimen.className = "sa-font-specimen";
  const familyName = document.createElement("strong");
  const sample = document.createElement("div");
  sample.className = "sa-font-sample";
  const styles = document.createElement("select");
  styles.setAttribute("aria-label", msg("font-style"));
  const similar = button(msg("font-similar-action"), "sa-font-action sa-font-similar");
  similar.setAttribute("aria-label", msg("font-similar"));
  const status = document.createElement("span");
  status.className = "sa-font-status";
  status.setAttribute("role", "status");
  specimen.append(familyName, sample, status);
  const previewControls = document.createElement("div");
  previewControls.className = "sa-font-preview-controls";
  previewControls.append(styles, similar);
  const resizeHandle = button("", "sa-font-resize");
  resizeHandle.title = msg("font-resize");
  resizeHandle.setAttribute("aria-label", msg("font-resize"));
  details.append(footerStar, specimen, previewControls);
  popup.append(header, resultPane, details, resizeHandle);
  element.append(trigger, popup);

  let families = scratchFamilies;
  let familiesByName = new Map(families.map((family) => [family.name, family]));
  let { recent, starred, popupPosition, popupHeight } = readPreferences() || { recent: [], starred: new Set() };
  let browsing = false;
  let projectFonts = new Set();
  let similarView = null;
  const selectedTags = new Set();
  let matching = [];
  let shown = resultLimit;
  let rows = new Map();
  let active = null; // The face shown in the preview panel, including hover and keyboard navigation.
  let current = null; // The font applied in Scratch.
  let original; // The applied font when the picker opened.
  let selection; // The choice to apply when the picker closes. It may still be loading.
  let tool;
  let text;
  let hoverTimer;
  let menuTimer;
  let hovered;
  let generation = 0;
  let speculative;
  let menuActive = 0;
  let popupX = 0;
  let popupY = 0;
  let drag;
  const menuQueue = new Set();
  const pendingMenus = new Set();
  const unavailableMenus = new Set();

  function savePreferences(changes) {
    try {
      const saved = readPreferences();
      // Updating the layout in one editor should preserve fonts saved in another.
      localStorage.setItem(
        preferencesKey,
        JSON.stringify({ ...saved, starred: [...(saved?.starred || [])], ...changes })
      );
    } catch {
      // The picker remains usable if the browser blocks local storage.
    }
  }

  function updateLabel() {
    const font = selection && !selection.error ? selection.font : current;
    const name = font?.family.name || msg("font-families");
    triggerName.textContent = font?.style.endsWith("italic")
      ? msg("font-name-with-style", { font: name, style: msg("font-italic") })
      : name;
    triggerName.style.fontFamily =
      font && fontLoaded(font) ? (font.family.native ? font.name : JSON.stringify(font.name)) : "";
    trigger.title =
      font && font.style !== "regular"
        ? msg("font-name-with-style", { font: name, style: styleLabelFor(font, msg) })
        : name;
    trigger.setAttribute("aria-label", msg("font-current", { font: triggerName.textContent }));
    updateWeight(font);
  }

  function paintMenuRow({ family, label }) {
    const name = family.native || family.faces ? menuName(family) : original?.name;
    if (name) label.style.fontFamily = family.native ? name : JSON.stringify(name);
  }

  function updateStar(star, family) {
    const marked = starred.has(family.name);
    star.setAttribute("aria-pressed", String(marked));
    star.title = msg(marked ? "font-unstar" : "font-star", { font: family.name });
    star.setAttribute("aria-label", star.title);
  }

  function drainMenuQueue() {
    if (popup.hidden) return;
    for (const row of menuQueue) {
      if (menuActive >= menuConcurrency) return;
      menuQueue.delete(row);
      const entry = rows.get(row);
      const family = entry?.family;
      if (!family?.menu || pendingMenus.has(family.menu) || unavailableMenus.has(family.menu)) continue;
      if (menuName(family)) {
        paintMenuRow(entry);
        continue;
      }
      menuActive++;
      pendingMenus.add(family.menu);
      loadMenuFont(family)
        .catch(() => unavailableMenus.add(family.menu))
        .finally(() => {
          menuActive--;
          pendingMenus.delete(family.menu);
          for (const entry of rows.values()) if (entry.family === family) paintMenuRow(entry);
          drainMenuQueue();
        });
    }
  }

  const observer = new IntersectionObserver(
    (entries) => {
      for (const { target, isIntersecting } of entries) {
        if (isIntersecting && rows.has(target)) menuQueue.add(target);
        else menuQueue.delete(target);
      }
      drainMenuQueue();
    },
    { root: resultPane }
  );

  function selectedFamily() {
    const family = (selection?.font || original)?.family;
    return familiesByName.get(family?.name) || family;
  }

  function updateSelectionControls() {
    const picked = selectedFamily();
    const family = picked?.colorFont ? null : picked;
    const selected = selection?.font || original;
    styles.replaceChildren();
    if (family?.faces) {
      for (const font of family.faces.values()) styles.add(new Option(styleLabelFor(font, msg), font.style));
    }
    styles.hidden = styles.options.length < 2;
    if (selected) styles.value = selected.style;

    similar.hidden = !browsing || !!similarView || !Object.keys(family?.tags || {}).length;
    if (family) similar.title = msg("font-similar-to", { font: family.name });
  }

  function updateDetails() {
    const sampleLine = getText()?.content.trim().split("\n", 1)[0];
    familyName.textContent = (sampleLine && active?.family.name) || "";
    familyName.hidden = !familyName.textContent;
    sample.textContent = active ? sampleLine || active.family.name : "";
    sample.style.fontFamily =
      active && fontLoaded(active) ? (active.family.native ? active.name : JSON.stringify(active.name)) : "";
    footerStar.hidden = !active || !!active.family.colorFont;
    if (!footerStar.hidden) updateStar(footerStar, active.family);
    updateRows();
  }

  function updateRows() {
    const row = hovered || [...rows].find(([, { family }]) => family.name === active?.family.name)?.[0];
    if (row) search.setAttribute("aria-activedescendant", row.id);
    else search.removeAttribute("aria-activedescendant");
    // Keep the row actions tabbable for the active result only.
    const tabRow = row || rows.keys().next().value;
    for (const [item, { family, star, forget }] of rows) {
      item.setAttribute("aria-selected", family.name === (selection?.font || original)?.family.name);
      item.classList.toggle("sa-font-option-previewing", item === row);
      star.tabIndex = item === tabRow ? 0 : -1;
      if (forget) forget.tabIndex = star.tabIndex;
    }
  }

  function faceFor(family) {
    const previous = browsing ? null : recent.find(({ name }) => name === family.name);
    const selected = selection?.font || original;
    return selected?.family.name === family.name ? selected : family.faces?.get(previous?.style) || family.defaultFace;
  }

  function showFace(font) {
    active = font;
    updateDetails();
  }

  function stopHover() {
    generation++;
    clearTimeout(hoverTimer);
    status.textContent = "";
  }

  function restoreSelection() {
    hovered = null;
    stopHover();
    showFace(selection?.font || original);
    const target = getText();
    if (selection && !selection.waiting && !selection.error && target) previewFont(target, selection.font);
    else clearPreview();
    if (selection?.error) status.textContent = msg(selection.error);
    else if (selection?.waiting) status.textContent = msg("google-loading");
  }

  function movePopup(x, y) {
    if (popup.hidden) return;
    const { left, top, width, height } = popup.getBoundingClientRect();
    const anchorX = left - popupX;
    const anchorY = top - popupY;
    popupX = Math.max(0, Math.min(window.innerWidth - width, anchorX + x)) - anchorX;
    popupY = Math.max(0, Math.min(window.innerHeight - height, anchorY + y)) - anchorY;
    popup.style.translate = `${popupX}px ${popupY}px`;
  }

  function positionPopup() {
    if (popup.hidden) return;
    popup.classList.toggle("sa-font-positioned", Boolean(popupPosition));
    if (!popupPosition) {
      movePopup(0, 0);
      return;
    }
    const { left, top } = popup.getBoundingClientRect();
    movePopup(popupX + popupPosition.left - left, popupY + popupPosition.top - top);
  }

  function rememberPosition() {
    const { left, top } = popup.getBoundingClientRect();
    popupPosition = { left, top };
    positionPopup();
    savePreferences({ popupPosition });
  }

  function renderTags() {
    for (const [id, control] of tagButtons) control.setAttribute("aria-pressed", String(selectedTags.has(id)));
  }

  function refreshResults() {
    shown = resultLimit;
    resultPane.scrollTop = 0;
    restoreSelection();
    renderResults();
  }

  function toggleTag(id) {
    if (selectedTags.has(id)) selectedTags.delete(id);
    else selectedTags.add(id);
    refreshResults();
  }

  function renderView() {
    popup.classList.toggle("sa-font-browsing", browsing);
    popup.classList.toggle("sa-font-similar-view", !!similarView);
    filters.hidden = !browsing || !!similarView;
    similarHeader.hidden = !similarView;
    if (similarView) {
      similarLabel.textContent = msg("font-similar-to", { font: similarView.family.name });
      similarLabel.title = similarLabel.textContent;
    }
    browseToggle.setAttribute("aria-pressed", String(browsing));
    search.placeholder = msg(similarView ? "font-search-similar" : browsing ? "font-search" : "font-quick-search");
    search.setAttribute("aria-label", search.placeholder);
  }

  function requestCatalogue() {
    if (families !== scratchFamilies) return;
    loadCatalogue()
      .then((google) => {
        if (families !== scratchFamilies) return;
        // Keep colour faces registered for older costumes. The picker exports single-colour outlines.
        families = [...scratchFamilies, ...google.filter(({ colorFont }) => !colorFont)];
        familiesByName = new Map(families.map((family) => [family.name, family]));
        if (!popup.hidden) renderResults();
      })
      .catch(() => {
        if (!popup.hidden) status.textContent = msg("font-catalogue-error");
      });
  }

  function switchView(next) {
    if (similarView) search.value = similarView.query;
    similarView = null;
    browsing = next;
    renderView();
    refreshResults();
    positionPopup();
    search.focus({ preventScroll: true });
    if (browsing) requestCatalogue();
  }

  function personalFontNames() {
    return new Set([original?.family.name, ...recent.map(({ name }) => name), ...starred, ...projectFonts]);
  }

  function personalFonts() {
    const own = [];
    for (const name of personalFontNames()) {
      const family = familiesByName.get(name) || (original?.family.name === name ? original?.family : null);
      if (family && !family.native && !family.colorFont) own.push(family);
    }
    return own;
  }

  function findResults(query, headings) {
    const personal = browsing ? [] : personalFonts();
    const candidates = browsing ? families : [...personal, ...scratchFamilies];
    const ranked = findFontResults(candidates, query, {
      selectedTags: browsing ? [...selectedTags] : [],
      tagLabels: browsing ? tags : [],
      compareNames: alphabetical.compare,
      similarTo: similarView?.family,
    });
    if (ranked) {
      if (ranked.suggestedCount) {
        headings.set(ranked.families[0], msg("font-suggested"));
        headings.set(ranked.families[ranked.suggestedCount], msg("font-more-matches"));
      }
      return ranked.families;
    }
    if (!browsing) {
      if (personal.length) headings.set(personal[0], msg("font-your-fonts"));
      headings.set(scratchFamilies[0], msg("font-scratch"));
      return candidates;
    }
    const picks = defaultSuggestions.map((name) => familiesByName.get(name)).filter(Boolean);
    const remaining = families.filter((family) => !picks.includes(family));
    if (picks.length) headings.set(picks[0], msg("font-suggested"));
    if (remaining.length) headings.set(remaining[0], msg("font-all"));
    return [...picks, ...remaining];
  }

  function renderResults() {
    if (hovered) restoreSelection();
    clearTimeout(menuTimer);
    observer.disconnect();
    menuQueue.clear();
    rows = new Map();
    results.replaceChildren();
    const headings = new Map();
    matching = findResults(search.value, headings);
    const typed = search.value.trim();
    const noQuickMatches = !browsing && !matching.length && !!typed;
    const noPersonalFonts = !browsing && !typed && matching.every((family) => family.native);
    discovery.hidden = !noQuickMatches && !noPersonalFonts;
    if (!discovery.hidden) {
      discoveryLabel.className = noQuickMatches ? "sa-font-empty" : "sa-font-section";
      discoveryLabel.textContent = msg(noQuickMatches ? "font-no-quick-results" : "font-your-fonts");
      discover.textContent = noQuickMatches
        ? msg("font-search-all-for", { query: typed })
        : msg("font-explore", { moreFonts: browseToggle.textContent });
    }
    browseToggle.title = msg(browsing ? "font-quick-view" : "font-browse-all");
    renderTags();
    more.hidden = matching.length <= shown;
    matching = matching.slice(0, shown);
    matching.forEach((family, index) => {
      if (headings.has(family)) {
        const section = Object.assign(document.createElement("div"), {
          className: "sa-font-section",
          textContent: headings.get(family),
        });
        section.setAttribute("aria-hidden", "true");
        results.appendChild(section);
      }
      const row = document.createElement("div");
      row.className = "sa-font-row";
      row.id = "sa-font-result-" + index;
      row.setAttribute("role", "row");
      const star = button("", "sa-font-action sa-font-star");
      const choose = button("", "sa-font-result");
      choose.tabIndex = -1;
      const label = Object.assign(document.createElement("span"), { textContent: family.name });
      choose.append(label);
      const controls = [star, choose];
      let forget;
      if (!browsing && !family.native && recent.some(({ name }) => name === family.name)) {
        forget = button("", "sa-font-action sa-font-forget");
        forget.title = msg("font-forget", { font: family.name });
        forget.setAttribute("aria-label", forget.title);
        controls.push(forget);
      }
      // Keep the row actions independent of font selection.
      for (const control of controls) {
        const cell = document.createElement("div");
        cell.setAttribute("role", "gridcell");
        cell.append(control);
        row.append(cell);
      }
      const entry = { family, star, label, forget };
      rows.set(row, entry);
      paintMenuRow(entry);
      updateStar(star, family);
      results.appendChild(row);
    });
    if (!matching.length && !noQuickMatches) {
      const empty = Object.assign(document.createElement("div"), {
        textContent: msg(browsing ? "font-no-results" : "font-no-quick-results"),
      });
      empty.className = "sa-font-empty";
      results.appendChild(empty);
    }
    showFace(active);
    updateSelectionControls();
    // Search stays local. Observe only the rows that remain visible when typing stops.
    menuTimer = setTimeout(() => {
      if (!popup.hidden) for (const row of rows.keys()) observer.observe(row);
    }, menuDelay);
  }

  async function previewFace(font) {
    const target = getText();
    const request = ++generation;
    const stillCurrent = () => request === generation && !popup.hidden && getTool() === tool && getText() === target;
    if (!fontLoaded(font)) status.textContent = msg("google-loading");
    let pending;
    try {
      if (speculative && !fontLoaded(font)) await speculative.catch(() => {});
      if (!stillCurrent()) return;
      pending = prepareFont(font, target, stillCurrent);
      if (!fontLoaded(font)) speculative = pending;
      const error = await pending;
      if (!stillCurrent()) return;
      status.textContent = error ? msg(error) : "";
      if (error) return;
      showFace(font);
      for (const entry of rows.values()) if (entry.family === font.family) paintMenuRow(entry);
      if (target) previewFont(target, font);
    } catch {
      if (request === generation) status.textContent = msg("google-load-error");
    } finally {
      if (speculative === pending) speculative = null;
    }
  }

  function selectFont(font) {
    if (!font) return;
    hovered = null;
    stopHover();
    const target = getText();
    const choice = { font, target, waiting: !fontLoaded(font), error: "", applyWhenReady: false };
    selection = choice;
    updateLabel();
    updateSelectionControls();
    const stillCurrent = () => selection === choice && !popup.hidden && getTool() === tool && getText() === target;
    const finish = (error) => {
      if (!stillCurrent()) return;
      choice.waiting = false;
      choice.error = error;
      if (choice.applyWhenReady && !choice.error) {
        applySelection();
      } else {
        updateLabel();
        if (!hovered || rows.get(hovered)?.family.name === font.family.name) restoreSelection();
      }
    };
    if (choice.waiting) {
      restoreSelection();
      prepareFont(font, target, stillCurrent).then(finish);
    } else finish(fontOutlineError(font, target));
  }

  /** Apply before Scratch ends text editing. Return false while the choice needs to finish loading. */
  function applySelection() {
    if (popup.hidden) return true;
    if (!selection || selection.error) {
      close();
      return true;
    }
    if (selection.waiting) {
      selection.applyWhenReady = true;
      restoreSelection();
      return false;
    }
    const { font, target } = selection;
    close();
    if (target === getText() && tool === getTool()) {
      const entry = { name: font.family.name, style: font.style };
      recent = [entry, ...recent.filter(({ name }) => name !== entry.name)].slice(0, 8);
      savePreferences({ recent });
      applyFont(target, font);
    }
    return true;
  }

  function close(focus = false) {
    if (popup.hidden) return;
    stopHover();
    selection = null;
    clearPreview();
    updateLabel();
    clearTimeout(menuTimer);
    observer.disconnect();
    menuQueue.clear();
    if (drag?.handle.hasPointerCapture(drag.pointerId)) drag.handle.releasePointerCapture(drag.pointerId);
    drag = null;
    popup.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
    search.setAttribute("aria-expanded", "false");
    search.removeAttribute("aria-activedescendant");
    if (focus) trigger.focus();
  }

  trigger.addEventListener("click", () => {
    if (!popup.hidden) return applySelection();
    tool = getTool();
    if (!tool) return;
    popupX = popupY = 0;
    popup.style.translate = "";
    popup.hidden = false;
    trigger.setAttribute("aria-expanded", "true");
    search.setAttribute("aria-expanded", "true");
    shown = resultLimit;
    search.value = "";
    const saved = readPreferences();
    if (saved) ({ recent, starred, popupPosition, popupHeight } = saved);
    if (popupHeight) popup.style.setProperty("--sa-font-height", `${popupHeight}px`);
    else popup.style.removeProperty("--sa-font-height");
    browsing = false;
    projectFonts = getProjectFonts();
    similarView = null;
    selectedTags.clear();
    resultPane.scrollTop = 0;
    original = current;
    selection = null;
    active = original;
    renderView();
    renderResults();
    positionPopup();
    search.focus();
    if ([...personalFontNames()].some((name) => name && !scratchFontFor(name))) requestCatalogue();
  });
  element.addEventListener("focusout", (event) => {
    if (event.relatedTarget && !element.contains(event.relatedTarget) && !applySelection()) search.focus();
  });
  function bindDrag(handle, move, finish) {
    handle.addEventListener("pointerdown", (event) => {
      if (event.button !== 0 || drag) return;
      event.preventDefault();
      const { pointerId, clientX, clientY } = event;
      drag = { handle, pointerId, clientX, clientY, popupX, popupY, height: popup.offsetHeight };
      handle.setPointerCapture(pointerId);
    });
    handle.addEventListener("pointermove", (event) => {
      if (drag?.handle !== handle || drag.pointerId !== event.pointerId) return;
      move(drag, event.clientX - drag.clientX, event.clientY - drag.clientY);
    });
    handle.addEventListener("lostpointercapture", () => {
      if (drag?.handle !== handle) return;
      const start = drag;
      drag = null;
      finish(start);
    });
  }

  function resizePopup(height) {
    const max = window.innerHeight - 16;
    popupHeight = Math.min(max, Math.max(240, height));
    popup.style.setProperty("--sa-font-height", `${popupHeight}px`);
    positionPopup();
  }

  bindDrag(
    dragHandle,
    (start, x, y) => movePopup(start.popupX + x, start.popupY + y),
    (start) => {
      if (start.popupX !== popupX || start.popupY !== popupY) rememberPosition();
    }
  );
  bindDrag(
    resizeHandle,
    (start, _x, y) => resizePopup(start.height + y),
    (start) => {
      if (start.height !== popup.offsetHeight) savePreferences({ popupHeight });
    }
  );
  dragHandle.addEventListener("keydown", (event) => {
    const direction = dragDirections[event.key];
    if (!direction) return;
    event.preventDefault();
    event.stopPropagation();
    const distance = event.shiftKey ? 48 : 16;
    movePopup(popupX + direction[0] * distance, popupY + direction[1] * distance);
    rememberPosition();
  });
  resizeHandle.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    event.preventDefault();
    const step = event.shiftKey ? 48 : 16;
    resizePopup(popup.offsetHeight + (event.key === "ArrowDown" ? step : -step));
    savePreferences({ popupHeight });
  });
  window.addEventListener("resize", positionPopup);
  search.addEventListener("input", refreshResults);
  browseToggle.addEventListener("click", () => switchView(!browsing));
  discover.addEventListener("click", () => switchView(true));
  function toggleStar(family) {
    const { name } = family;
    if (!starred.delete(name)) starred.add(name);
    savePreferences({ starred: [...starred] });
    if (!browsing && !family.native && !personalFontNames().has(name)) {
      // A favourite-only font leaves the quick list when its star is removed.
      if (results.contains(document.activeElement)) search.focus({ preventScroll: true });
      restoreSelection();
      renderResults();
      return;
    }
    for (const entry of rows.values()) if (entry.family.name === name) updateStar(entry.star, entry.family);
    if (active?.family.name === name) updateStar(footerStar, active.family);
  }
  footerStar.addEventListener("click", () => {
    const family = selectedFamily();
    if (family && !family.colorFont) toggleStar(family);
  });
  function forgetRecent(family) {
    recent = recent.filter(({ name }) => name !== family.name);
    savePreferences({ recent });
    // Applying a staged choice would immediately put this font back in Recent.
    if (selection?.font.family.name === family.name) selection = null;
    updateLabel();
    restoreSelection();
    const scroll = resultPane.scrollTop;
    search.focus({ preventScroll: true });
    renderResults();
    resultPane.scrollTop = scroll;
  }
  similar.addEventListener("click", () => {
    const family = selectedFamily();
    if (!family) return;
    // The tag selection stays in Browse while Similar has its own search and scroll position.
    similarView = { family, query: search.value, shown, scrollTop: resultPane.scrollTop };
    search.value = "";
    renderView();
    refreshResults();
    search.focus({ preventScroll: true });
  });
  back.addEventListener("click", () => {
    if (!similarView) return;
    const previous = similarView;
    similarView = null;
    search.value = previous.query;
    shown = previous.shown;
    renderView();
    restoreSelection();
    renderResults();
    resultPane.scrollTop = previous.scrollTop;
    search.focus({ preventScroll: true });
  });
  more.addEventListener("click", () => {
    shown += resultLimit;
    const scroll = resultPane.scrollTop;
    renderResults();
    resultPane.scrollTop = scroll;
    if (more.hidden) search.focus({ preventScroll: true });
  });
  results.addEventListener("pointermove", (event) => {
    const row = event.target.closest(".sa-font-row");
    if (event.pointerType === "touch" || hovered === row) return;
    if (!rows.has(row)) {
      if (hovered) restoreSelection();
      return;
    }
    const font = faceFor(rows.get(row).family);
    if (font === active && font === (selection?.font || original)) {
      restoreSelection();
      hovered = row;
      return;
    }
    hovered = row;
    stopHover();
    updateRows();
    hoverTimer = setTimeout(() => {
      if (hovered !== row) return;
      if (font === (selection?.font || original)) {
        restoreSelection();
        hovered = row;
      } else {
        previewFace(font);
      }
    }, hoverDelay);
  });
  results.addEventListener("pointerleave", restoreSelection);
  function restoreFooterSelection() {
    if (active !== (selection?.font || original)) restoreSelection();
  }
  details.addEventListener("focusin", restoreFooterSelection);
  details.addEventListener("pointerenter", restoreFooterSelection);
  results.addEventListener("click", (event) => {
    const entry = rows.get(event.target.closest(".sa-font-row"));
    if (!entry) return;
    if (event.target.closest(".sa-font-star")) toggleStar(entry.family);
    else if (event.target.closest(".sa-font-forget")) forgetRecent(entry.family);
    else if (event.detail === 2 && selection?.font.family.name === entry.family.name && !selection.error) {
      // The first click already staged this face, including any load in progress.
      applySelection();
    } else selectFont(faceFor(entry.family));
  });
  styles.addEventListener("change", () => {
    selectFont(selectedFamily()?.faces?.get(styles.value));
  });
  element.addEventListener("keydown", (event) => {
    if (popup.hidden || event.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close(true);
    }
    const fromSearch = event.target === search;
    const fromRowAction = results.contains(event.target) && event.target.matches(".sa-font-star, .sa-font-forget");
    const fromPopupAction = [footerStar, similar, back, discover].includes(event.target);
    if ((fromRowAction || fromPopupAction) && event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) event.target.click();
    } else if (fromSearch && event.key === "Enter") {
      event.preventDefault();
      const family =
        rows.get(hovered)?.family || matching.find(({ name }) => name === active?.family.name) || matching[0];
      if (family) selectFont(faceFor(family));
      else if (!browsing && search.value.trim()) switchView(true);
    } else if ((fromSearch || fromRowAction) && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      stopHover();
      const step = event.key === "ArrowDown" ? 1 : -1;
      const visibleRows = [...rows.keys()];
      const focusedRow = fromRowAction ? event.target.closest(".sa-font-row") : hovered;
      const currentIndex = focusedRow
        ? visibleRows.indexOf(focusedRow)
        : matching.findIndex(({ name }) => name === active?.family.name);
      hovered = null;
      const index = Math.min(matching.length - 1, Math.max(0, currentIndex + step));
      const row = visibleRows[index];
      if (!row) return;
      const { family, star } = rows.get(row);
      const font = faceFor(family);
      showFace(font);
      row.scrollIntoView({ block: "nearest" });
      if (fromRowAction) star.focus({ preventScroll: true });
      if (fontLoaded(font)) previewFace(font);
    }
  });

  return {
    element,
    caret,
    close,
    applySelection,
    update(nextTool, nextText) {
      if (tool !== nextTool || text !== nextText) close();
      tool = nextTool;
      text = nextText;
      trigger.disabled = !tool;
      const name = getCurrentFont();
      current = fontFor(name) || scratchFontFor(name);
      updateLabel();
    },
  };
}
