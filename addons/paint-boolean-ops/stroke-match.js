import { dataToPaperItem } from "../../libraries/thirdparty/cs/paper-vector-offset-client.min.js";

// Compare the filled outline returned by the Worker with how Scratch's
// Paper.js draws the original stroke. Render both on an offscreen canvas
// so editor zoom, selections and other artwork cannot affect the comparison.
export function makeStrokeMatcher(input, paper) {
  const canvas = document.createElement("canvas");
  canvas.setAttribute("hidpi", "off");
  canvas.width = canvas.height = 512;
  const scope = new paper.PaperScope();
  scope.setup(canvas);
  scope.view.autoUpdate = false;
  const source = dataToPaperItem(scope, input.contours ?? [input], { insert: true });
  const reader = document.createElement("canvas");
  reader.width = reader.height = 512;
  const ctx = reader.getContext("2d", { willReadFrequently: true });
  ctx.globalCompositeOperation = "copy";
  source.strokeColor = "black";
  source.fillColor = null;
  function mask() {
    scope.activate();
    scope.view.update();
    ctx.drawImage(canvas, 0, 0);
    const w = canvas.width,
      h = canvas.height,
      data = ctx.getImageData(0, 0, w, h).data;
    const alpha = new Uint8Array(w * h);
    for (let i = 0; i < alpha.length; i++) alpha[i] = data[i * 4 + 3];
    return alpha;
  }
  // Render the stroke and candidate fill separately, returning their alpha
  // masks in the same coordinate space. A retry can reuse the original frame.
  function capture(paths, width, style, frame) {
    scope.activate();
    source.visible = true;
    source.strokeWidth = width;
    source.strokeCap = style.cap;
    source.strokeJoin = style.join;
    source.miterLimit = style.miterLimit;
    const fill = dataToPaperItem(scope, paths, { insert: true, style: { fillColor: "black" } });
    if (fill) fill.visible = false;
    const bounds = fill ? source.strokeBounds.unite(fill.bounds) : source.strokeBounds;
    const scale = frame?.scale ?? Math.min(2.5, 496 / Math.max(bounds.width, bounds.height, 1));
    scope.view.zoom = scale;
    scope.view.center = frame
      ? new scope.Point(frame.origin.x + 256 / scale, frame.origin.y + 256 / scale)
      : bounds.center;
    const origin = scope.view.viewToProject(new scope.Point(0, 0));
    const alpha = mask();
    source.visible = false;
    if (fill) fill.visible = true;
    const output = mask();
    fill?.remove();
    return { alpha, output, width: canvas.width, height: canvas.height, scale, origin: { x: origin.x, y: origin.y } };
  }
  return { capture, dispose: () => scope.remove() };
}

function hasPaintNearby(mask, x, y, width, height, radius) {
  for (let row = Math.max(0, y - radius); row <= Math.min(height - 1, y + radius); row++) {
    for (let col = Math.max(0, x - radius); col <= Math.min(width - 1, x + radius); col++) {
      if (mask[row * width + col] > 127) return true;
    }
  }
  return false;
}

export function matchesPaint(reference, output, width, height) {
  let hasPaint = false;
  let fringePixels = 0;
  for (let i = 0; i < reference.length; i++) {
    const inStroke = reference[i] > 127;
    const inFill = output[i] > 127;
    if (!inStroke && !inFill) continue;
    hasPaint = true;
    const x = i % width;
    const y = Math.floor(i / width);
    // Ink on the canvas rim means the comparison may have clipped part of the stroke.
    if (x === 0 || y === 0 || x === width - 1 || y === height - 1) return false;
    if (inStroke === inFill) continue;
    const other = inStroke ? output : reference;
    if (hasPaintNearby(other, x, y, width, height, 1)) continue;
    // At a pointed cap, allow up to two antialias fringe pixels one pixel farther out.
    if (++fringePixels > 2 || !hasPaintNearby(other, x, y, width, height, 2)) return false;
  }
  return hasPaint;
}
