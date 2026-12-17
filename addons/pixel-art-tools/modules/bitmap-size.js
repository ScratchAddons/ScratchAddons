// Scratch Paint edits bitmaps on a 960 x 720 raster. Keep both edges on
// whole pixels, even when the source image or its rotation center is odd.
export const MAX_SIZE = { width: 960, height: 720 };

export const evenSize = (value, max) => Math.min(max, Math.max(2, 2 * Math.ceil(value / 2)));

export const getDefaultSize = (addon) => ({
  width: evenSize(addon.settings.get("defaultWidth"), MAX_SIZE.width),
  height: evenSize(addon.settings.get("defaultHeight"), MAX_SIZE.height),
});

// The rotation center can be outside the image. Leave enough room on both
// sides of the origin to keep every pixel in its original stage position.
export function getBitmapSize(width, height, centerX = width / 2, centerY = height / 2) {
  return {
    width: evenSize(2 * Math.max(centerX, width - centerX), MAX_SIZE.width),
    height: evenSize(2 * Math.max(centerY, height - centerY), MAX_SIZE.height),
  };
}
