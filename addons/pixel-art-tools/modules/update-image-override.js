import { getBitmapSize } from "./bitmap-size.js";
import { getSelectedCostume } from "./selected-costume.js";

/** @typedef {import("./types.js").PixelArtState} PixelArtState */

/**
 * @param {PixelArtState} state
 */
export function installUpdateImageOverride(addon, state) {
  const vm = addon.tab.traps.vm;
  const original = vm.updateBitmap;
  vm.updateBitmap = function (index, image, centerX, centerY, resolution) {
    const costume = this.editingTarget?.sprite.costumes[index];
    // Paint sends a transparent pixel for a blank conversion. Remember it
    // before the VM encodes the PNG, even when pixel mode is still off.
    const empty = image.width === 1 && image.height === 1 && image.data[3] === 0;
    if (costume && empty) state.emptyBitmaps.add(costume);
    else state.emptyBitmaps.delete(costume);
    if (
      addon.self.disabled ||
      !state.enabled ||
      !addon.settings.get("preventTrim") ||
      !costume ||
      costume.dataFormat === "svg" ||
      costume !== getSelectedCostume(this.editingTarget)
    ) {
      return original.apply(this, arguments);
    }

    // Scratch Paint has already composited any floating selection, shape or
    // text into this image and trimmed transparent margins. Restore the
    // margins here so we keep the selection and its position in the costume.
    const required = getBitmapSize(image.width, image.height, centerX, centerY);
    const width = empty ? state.pendingSize.width : Math.max(state.pendingSize.width, required.width);
    const height = empty ? state.pendingSize.height : Math.max(state.pendingSize.height, required.height);
    const x = width / 2 - centerX;
    const y = height / 2 - centerY;
    // Never truncate or shift a bitmap supplied outside Paint's native raster.
    if (
      !empty &&
      (!Number.isInteger(x) ||
        !Number.isInteger(y) ||
        x < 0 ||
        y < 0 ||
        x + image.width > width ||
        y + image.height > height)
    ) {
      return original.apply(this, arguments);
    }
    Object.assign(state.pendingSize, { width, height });
    if (image.width === width && image.height === height) return original.apply(this, arguments);

    const padded = new ImageData(width, height);
    if (!empty) {
      const stride = image.width * 4;
      for (let row = 0; row < image.height; row++) {
        padded.data.set(image.data.subarray(row * stride, (row + 1) * stride), ((y + row) * width + x) * 4);
      }
    }
    return original.call(this, index, padded, width / 2, height / 2, resolution);
  };
}
