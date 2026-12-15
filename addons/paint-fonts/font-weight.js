import { prepareFont, styleLabelFor, weightLabelFor } from "./google-fonts.js";

export default function createFontWeightControl({ msg, button, getText, getTool, applyFont, applyBold, beforeClick }) {
  const element = document.createElement("div");
  element.className = "sa-paint-fonts-weight";
  const boldIcon = button.firstElementChild;
  const label = Object.assign(document.createElement("span"), {
    className: "sa-paint-fonts-weight-label",
    hidden: true,
  });
  const caret = Object.assign(document.createElement("img"), { alt: "", draggable: false, hidden: true });
  button.append(label, caret);
  const popup = document.createElement("div");
  popup.className = "sa-paint-fonts-popup sa-paint-fonts-weight-popup";
  popup.hidden = true;
  const menu = document.createElement("div");
  menu.id = "sa-paint-fonts-weight-menu";
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", msg("font-weight"));
  const status = document.createElement("div");
  status.className = "sa-paint-fonts-weight-status";
  status.setAttribute("role", "status");
  popup.append(menu, status);
  element.append(button, popup);

  let text;
  let font;
  let faces = [];
  let boldVariant;
  let pressed;
  let request;

  function close(focus = false) {
    request = null;
    const wasOpen = !popup.hidden;
    popup.hidden = true;
    status.textContent = "";
    if (button.hasAttribute("aria-expanded")) button.setAttribute("aria-expanded", "false");
    if (focus && wasOpen) button.focus({ preventScroll: true });
  }

  async function choose(face, weight) {
    const target = getText();
    const tool = getTool();
    if (!target || !tool || target !== text) return;
    if (face && face.style === font.style) {
      close(true);
      applyFont(target, font);
      return;
    }
    const family = target.fontFamily;
    const choice = (request = Symbol());
    const current = () =>
      request === choice && getText() === target && getTool() === tool && target.fontFamily === family;
    if (face || font?.bold) {
      if (!popup.hidden) status.textContent = msg("google-loading");
      const error = await prepareFont(face || font, target, current, face ? "normal" : weight);
      if (!current()) return;
      if (error) {
        // A one-click Bold toggle can fail without ever opening the weight menu.
        menu.hidden = !faces.length;
        popup.hidden = false;
        status.textContent = msg(error);
        return;
      }
    }
    close(true);
    if (face) applyFont(target, face);
    else applyBold(weight);
  }

  function open() {
    menu.replaceChildren();
    menu.hidden = false;
    for (const face of faces) {
      const item = Object.assign(document.createElement("button"), {
        type: "button",
        textContent: weightLabelFor(face, msg),
        tabIndex: -1,
      });
      item.setAttribute("role", "menuitemradio");
      item.setAttribute("aria-checked", String(face.style === font.style));
      item.addEventListener("click", () => choose(face));
      menu.append(item);
    }
    popup.hidden = false;
    button.setAttribute("aria-expanded", "true");
    (menu.querySelector('[aria-checked="true"]') || menu.firstElementChild).focus({ preventScroll: true });
  }

  button.addEventListener("click", () => {
    beforeClick();
    if (!faces.length) {
      close();
      choose(boldVariant, pressed ? "normal" : "bold");
    } else if (popup.hidden) open();
    else close(true);
  });
  element.addEventListener("focusout", (event) => {
    if (!popup.hidden && event.relatedTarget && !element.contains(event.relatedTarget)) close();
  });
  element.addEventListener("keydown", (event) => {
    if (event.key === " " || event.key === "Enter") {
      // The editor handles Space at document level.
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) event.target.click();
    } else if (event.key === "Escape" && !popup.hidden) {
      event.preventDefault();
      event.stopPropagation();
      close(true);
    } else if (faces.length && ["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      event.stopPropagation();
      if (popup.hidden) {
        beforeClick();
        open();
        return;
      }
      const items = [...menu.children];
      const index = items.indexOf(document.activeElement);
      const step = event.key === "ArrowDown" ? 1 : -1;
      const next =
        event.key === "Home"
          ? 0
          : event.key === "End"
            ? items.length - 1
            : (index + step + items.length) % items.length;
      items[next].focus();
    }
  });

  return {
    element,
    caret,
    close,
    update(target, face, isBold) {
      if (text !== target || font !== face) close();
      text = target;
      font = face;
      pressed = isBold;
      const available = font?.family.faces;
      const italic = font?.style.endsWith("italic");
      const normal = italic ? "italic" : "regular";
      const heavy = italic ? "700italic" : "700";
      boldVariant = available?.get(font.style === normal ? heavy : normal);
      const choices = available
        ? [...available.values()].filter((variant) => variant.style.endsWith("italic") === italic)
        : [];
      // Scratch and ordinary Regular/Bold pairs keep the one-click control.
      const hasMenu = choices.length > 1 && !(choices.length === 2 && available.has(normal) && available.has(heavy));
      faces = hasMenu ? choices : [];
      boldIcon.hidden = hasMenu;
      label.hidden = !hasMenu;
      if (hasMenu) label.textContent = weightLabelFor(font, msg);
      caret.hidden = !hasMenu;
      button.classList.toggle("sa-paint-fonts-weight-trigger", hasMenu);
      const enabled = hasMenu || !font || font.bold || boldVariant;
      button.disabled = !text || !enabled;
      button.title = hasMenu
        ? msg("font-weight-current", { weight: styleLabelFor(font, msg) })
        : msg(enabled ? "bold" : "google-no-bold");
      button.setAttribute("aria-label", button.title);
      if (hasMenu) {
        button.removeAttribute("aria-pressed");
        button.setAttribute("aria-haspopup", "menu");
        button.setAttribute("aria-controls", menu.id);
        button.setAttribute("aria-expanded", String(!popup.hidden));
      } else {
        button.removeAttribute("aria-haspopup");
        button.removeAttribute("aria-controls");
        button.removeAttribute("aria-expanded");
        button.setAttribute("aria-pressed", String(font?.style.startsWith("700") || pressed));
      }
    },
  };
}
