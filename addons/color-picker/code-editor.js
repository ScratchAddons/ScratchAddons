import { normalizeHex, getHexRegex } from "../../libraries/common/cs/normalize-color.js";
import RateLimiter from "../../libraries/common/cs/rate-limiter.js";

export default async ({ addon, msg }) => {
  const { FieldColourSlider, DropDownDiv } = await addon.tab.traps.getBlockly();
  const originalShowEditor = FieldColourSlider?.prototype.showEditor_;
  const originalUpdateValue = FieldColourSlider?.prototype.doValueUpdate_;
  if (!originalShowEditor || !originalUpdateValue) return;

  // 250-ms rate limit
  const rateLimiter = new RateLimiter(250);
  const setColor = (hex, field) => {
    if (addon.self.disabled) return;
    // Blockly 13 commits the final color on close. Use its slider path so one
    // hex edit takes just one Undo, even if the picker stays open.
    if (field.setIntermediateValue && field.updateSliderValues && DropDownDiv.getOwner() === field) {
      field.setIntermediateValue(hex);
      field.updateSliderValues();
      return;
    }
    if (!field.activateEyedropperInternal_) return;
    // Pretend that the color was selected using the eyedropper
    // so that Scratch updates the sliders
    const oldActivateEyedropper = FieldColourSlider.activateEyedropper_;
    FieldColourSlider.activateEyedropper_ = (callback) => callback(hex);
    try {
      field.activateEyedropperInternal_();
    } finally {
      FieldColourSlider.activateEyedropper_ = oldActivateEyedropper;
    }
  };
  const addColorPicker = (field) => {
    const element = DropDownDiv.getContentDiv().querySelector("button.scratchEyedropper");
    if (!element) return;
    rateLimiter.abort(false);
    const defaultColor = field.getValue();
    const saColorPicker = Object.assign(document.createElement("div"), {
      className: "sa-color-picker sa-color-picker-code",
    });
    addon.tab.displayNoneWhileDisabled(saColorPicker);
    const saColorPickerColor = Object.assign(document.createElement("input"), {
      className: "sa-color-picker-color sa-color-picker-code-color",
      type: "color",
      value: defaultColor || "#000000",
    });
    const saColorPickerText = Object.assign(document.createElement("input"), {
      className: addon.tab.scratchClass("input_input-form", {
        others: "sa-color-picker-text sa-color-picker-code-text",
      }),
      type: "text",
      pattern: "^#?([0-9a-fA-F]{3}){1,2}$",
      placeholder: msg("hex"),
      value: defaultColor || "",
    });
    saColorPickerColor.addEventListener("input", () =>
      rateLimiter.limit(() => setColor((saColorPickerText.value = saColorPickerColor.value), field))
    );
    saColorPickerText.addEventListener("change", () => {
      const { value } = saColorPickerText;
      if (!getHexRegex().test(value)) return;
      setColor((saColorPickerColor.value = normalizeHex(value)), field);
    });
    saColorPicker.appendChild(saColorPickerColor);
    saColorPicker.appendChild(saColorPickerText);
    element.parentElement.insertBefore(saColorPicker, element);
    DropDownDiv.repositionForWindowResize();
  };
  FieldColourSlider.prototype.showEditor_ = function (...args) {
    const result = originalShowEditor.call(this, ...args);
    // Scratch opens the picker by block or by field. Opening it again closes it
    // on Blockly 13, so only adjust its position to fit the extra row.
    if (!addon.self.disabled && DropDownDiv.getOwner() === this) addColorPicker(this);
    return result;
  };
  // Both editors update the field value, but only the older one calls updateDom_.
  FieldColourSlider.prototype.doValueUpdate_ = function (...args) {
    originalUpdateValue.call(this, ...args);
    if (addon.self.disabled || DropDownDiv.getOwner() !== this) return;
    const div = DropDownDiv.getContentDiv();
    const saColorPickerColor = div.querySelector(".sa-color-picker-color.sa-color-picker-code-color");
    const saColorPickerText = div.querySelector(".sa-color-picker-text.sa-color-picker-code-text");
    if (!saColorPickerColor || !saColorPickerText) return;
    const color = this.getValue();
    saColorPickerColor.value = color || "#000000";
    saColorPickerText.value = color || "";
  };
};
