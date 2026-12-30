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
    // Use the slider preview so closing the picker creates just one Undo step.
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
    const content = DropDownDiv.getContentDiv();
    const element = content.querySelector("button.scratchEyedropper");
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
    content.classList.add("sa-color-picker-dropdown");
    content.insertBefore(saColorPicker, element);
    // Reposition the open picker to fit the extra row. Showing it again can close it.
    DropDownDiv.repositionForWindowResize();
  };
  FieldColourSlider.prototype.showEditor_ = function (...args) {
    const result = originalShowEditor.call(this, ...args);
    if (!addon.self.disabled && DropDownDiv.getOwner() === this) addColorPicker(this);
    return result;
  };
  // Keep the hex input in sync when the sliders change.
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
