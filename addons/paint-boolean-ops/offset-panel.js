/** Shared controls for the wide-toolbar and More-menu launchers. Each preview mounts a fresh slider. */
export function createOffsetPanel(msg) {
  const node = (tag, cls, text) => {
    const element = document.createElement(tag);
    if (cls) element.className = "sa-pbo-" + cls;
    if (text) element.textContent = text;
    return element;
  };
  const panel = node("div", "expand-popover");
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", msg("offset"));
  panel.hidden = true;
  const modes = node("div", "effects");
  modes.setAttribute("role", "group");
  modes.setAttribute("aria-label", msg("effect"));
  const effectButtons = ["offset", "sticker"].map((effect) => {
    const button = node("button", "effect", msg(effect));
    button.type = "button";
    button.dataset.effect = effect;
    modes.append(button);
    return button;
  });
  const row = node("div", "amount-row");
  const label = node("label");
  const amount = node("div", "amount");
  const value = node("input", "expand-value");
  value.id = "sa-pbo-distance";
  value.type = "text";
  value.inputMode = "decimal";
  value.autocomplete = "off";
  value.spellcheck = false;
  label.htmlFor = value.id;
  const unit = node("select", "expand-unit-toggle");
  unit.setAttribute("aria-label", msg("distance-unit"));
  unit.add(new Option("px", "pixels"));
  unit.add(new Option("%", "percent"));
  const fixedUnit = node("span", "fixed-unit", "px");
  amount.append(value, unit, fixedUnit);
  row.append(label, amount);

  const track = node("div", "track");
  const scale = node("div", "scale");
  scale.setAttribute("aria-hidden", "true");
  const stops = Array.from({ length: 3 }, () => node("span"));
  scale.append(...stops);
  const footer = node("div", "panel-footer");
  const keepRow = node("label", "keep-row");
  const keepInput = node("input", "keep-original");
  keepInput.type = "checkbox";
  keepRow.append(keepInput, document.createTextNode(msg("keep-original")));
  const modifier = /Mac|iPhone|iPad/.test(navigator.platform) ? "Option" : "Alt";
  const shortcut = node("kbd", null, modifier);
  shortcut.title = msg("offset-desc");
  keepRow.append(shortcut);
  const colourRow = node("label", "colour-row", msg("border-color"));
  const colour = node("input", "border-color");
  colour.type = "color";
  colour.value = "#ffffff";
  colourRow.append(colour);
  const done = node("button", "offset-done", msg("done"));
  done.type = "button";
  footer.append(keepRow, colourRow, done);
  panel.append(modes, row, track, scale, footer);

  function showMode(sticker) {
    const mode = sticker ? "sticker" : "offset";
    panel.dataset.effect = mode;
    for (const button of effectButtons) button.setAttribute("aria-pressed", String(button.dataset.effect === mode));
    label.textContent = msg(sticker ? "border-width" : "distance");
    unit.hidden = keepRow.hidden = sticker;
    fixedUnit.hidden = colourRow.hidden = !sticker;
    const labels = sticker ? ["none", null, "wider"] : ["shrink", "original", "grow"];
    stops.forEach((stop, i) => {
      stop.textContent = labels[i] ? msg(labels[i]) : "";
    });
  }
  return { panel, effectButtons, value, unit, keepInput, colour, track, done, showMode };
}
