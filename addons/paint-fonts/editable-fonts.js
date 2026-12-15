import { fontFor, fontLoaded, getOutline, loadFont, savedFont } from "./google-fonts.js";

const metadataKey = "saGoogleFont";
const fontHooks = Symbol.for("scratch-addons.paint-fonts");
const svgNamespace = "http://www.w3.org/2000/svg";
const undoPrefix = "scratch-paint/undo/";
const svgFontAttributes = new Set(["font-family", "font-size", "font-weight", "text-anchor", "xml:space"]);
const costumeFonts = new WeakMap();

// A solid, scaling stroke can be carried between coordinate spaces when the transform scales both axes equally.
function uniformStrokeScale(item, matrix) {
  if (!matrix || !item.strokeScaling || item.fillColor?.gradient || item.strokeColor?.gradient) return 0;
  const { a, b, c, d } = matrix;
  const xSquared = a * a + b * b;
  const ySquared = c * c + d * d;
  const tolerance = Math.max(xSquared, ySquared) * 0.0001;
  if (Math.abs(xSquared - ySquared) > tolerance || Math.abs(a * c + b * d) > tolerance) return 0;
  return Math.sqrt((xSquared + ySquared) / 2);
}

export function hasSavedFont(item) {
  return !!item.data[metadataKey];
}

export function clearSavedFont(item) {
  delete item.data[metadataKey];
}

function fontsInSvg(svg, parser) {
  const names = new Set();
  if (!svg.includes(metadataKey) && !svg.includes("<text")) return names;
  for (const node of parser
    .parseFromString(svg, "image/svg+xml")
    .querySelectorAll("text[font-family], [data-paper-data]")) {
    let family;
    const data = node.getAttribute("data-paper-data");
    if (data?.includes(metadataKey)) {
      try {
        family = JSON.parse(data)?.[metadataKey]?.family;
      } catch {
        // Other SVG editors can attach unrelated or malformed Paper data.
      }
    }
    family ||= node.getAttribute("font-family");
    if (typeof family === "string") names.add(family);
  }
  return names;
}

/** Find fonts in saved vector costumes, including text already exported as paths. */
export function projectFontNames(targets) {
  const assets = new Set();
  for (const target of targets) {
    if (!target.isOriginal) continue;
    for (const costume of target.getCostumes()) {
      if (costume.dataFormat === "svg" && costume.asset?.data) assets.add(costume.asset.data);
    }
  }
  const names = new Set();
  const decoder = new TextDecoder();
  const parser = new DOMParser();
  for (const bytes of assets) {
    let cached = costumeFonts.get(bytes);
    if (!cached) {
      // Scratch replaces the asset bytes when a vector costume is saved.
      cached = fontsInSvg(decoder.decode(bytes), parser);
      costumeFonts.set(bytes, cached);
    }
    for (const family of cached) names.add(family);
  }
  return names;
}

// Paper's SVG importer bakes the SVG transform into the path. Fit it back from the
// matching outline, and check every control point so reshaped artwork stays as artwork.
function recoverTextMatrix(paper, shape, pathData) {
  const pathsOf = (item) => (item instanceof paper.Path ? [item] : item.children);
  function getPoints(item, transform) {
    return pathsOf(item).flatMap((path) =>
      path.segments.flatMap(({ point, handleIn, handleOut }) =>
        [point, point.add(handleIn), point.add(handleOut)].map((coordinate) => transform(path, coordinate))
      )
    );
  }

  const imported = getPoints(shape, (path, point) => shape.parent.globalToLocal(path.localToGlobal(point)));
  function fit(original) {
    if (original.length < 3 || original.length !== imported.length) return null;

    const origin = original[0];
    let farthest = 0;
    let corner = 0;
    for (let index = 1; index < original.length; index++) {
      if (original[index].getDistance(origin, true) > original[farthest].getDistance(origin, true)) farthest = index;
    }
    const edge = original[farthest].subtract(origin);
    for (let index = 1; index < original.length; index++) {
      if (
        Math.abs(edge.cross(original[index].subtract(origin))) > Math.abs(edge.cross(original[corner].subtract(origin)))
      ) {
        corner = index;
      }
    }
    const otherEdge = original[corner].subtract(origin);
    const determinant = edge.cross(otherEdge);
    if (Math.abs(determinant) < 1e-7) return null;

    const horizontal = imported[farthest].subtract(imported[0]);
    const vertical = imported[corner].subtract(imported[0]);
    const x = horizontal.multiply(otherEdge.y).subtract(vertical.multiply(edge.y)).divide(determinant);
    const y = vertical.multiply(edge.x).subtract(horizontal.multiply(otherEdge.x)).divide(determinant);
    const offset = imported[0].subtract(x.multiply(origin.x)).subtract(y.multiply(origin.y));
    const matrix = new paper.Matrix(x.x, x.y, y.x, y.y, offset.x, offset.y);
    if (original.every((point, index) => matrix.transform(point).getDistance(imported[index]) < 0.003)) return matrix;
    return null;
  }

  function fitOutline(outline) {
    const points = () => getPoints(outline, (path, point) => path.localToGlobal(point));
    const matrix = fit(points());
    if (matrix) return matrix;
    // Scratch normalizes path winding on import, including after a horizontal or vertical flip.
    for (const contour of pathsOf(outline)) contour.reverse();
    return fit(points());
  }

  const makeOutline = () => new paper.CompoundPath({ insert: false, pathData });
  // Paper can remove redundant segments from the costume outline. Apply the same cleanup
  // to the reference and still check every remaining control point.
  return fitOutline(makeOutline()) || fitOutline(makeOutline().reduce({ simplify: true }));
}

export default function hookEditableFonts({ addon, paper, clearPreview }) {
  const pendingRestore = new WeakSet();
  const outlines = new WeakMap();

  function outlineFor(font, text) {
    const { content, fontSize, leading, justification, fontWeight } = text;
    const cached = outlines.get(text);
    if (
      cached?.font === font &&
      cached.content === content &&
      cached.fontSize === fontSize &&
      cached.leading === leading &&
      cached.justification === justification &&
      cached.fontWeight === fontWeight
    ) {
      return cached;
    }
    let pathData;
    try {
      if (content.trim()) pathData = getOutline(font, text);
    } catch {
      // Unsupported glyphs use browser text in the editor and Scratch text in the saved SVG.
    }
    const outline = { font, content, fontSize, leading, justification, fontWeight, pathData };
    outlines.set(text, outline);
    return outline;
  }

  // Other paint tools can render several passes of a label. Share the exact
  // contours and let them handle the whole label before the single-path fallback.
  const hooks = (paper.PointText[fontHooks] ??= {});
  hooks.glyphs = (text) => {
    const font = fontFor(text.fontFamily);
    return font && outlineFor(font, text);
  };
  const drawText = paper.PointText.prototype._draw;
  paper.PointText.prototype._draw = function (ctx, param, viewMatrix) {
    const outline = !addon.self.disabled && hooks.glyphs(this);
    if (!outline?.pathData) return drawText.apply(this, arguments);
    if (hooks.draw?.call(this, ctx, param, viewMatrix)) return;

    // Use the same glyph positions as the saved SVG while keeping Scratch's text tool and caret.
    const path = (outline.path ??= new Path2D(outline.pathData));
    this._setStyles(ctx, param, viewMatrix);
    if (this.hasFill()) {
      ctx.fill(path, this.fillRule);
      ctx.shadowColor = "transparent";
    }
    if (this.hasStroke()) ctx.stroke(path);
  };

  // Saving after a dynamic disable still needs portable outlines for existing custom text.
  const exportSVG = paper.Project.prototype.exportSVG;
  paper.Project.prototype.exportSVG = function (options) {
    if (options?.asString && options.bounds === "content") clearPreview();
    if (
      options?.bounds !== "content" ||
      !this.activeLayer?.data.isPaintingLayer ||
      !this.activeLayer.getItem({ class: paper.PointText, match: (text) => !!fontFor(text.fontFamily) })
    ) {
      return exportSVG.apply(this, arguments);
    }
    const exports = new Map();
    const svg = exportSVG.call(this, {
      ...options,
      // Bitmap conversion renders the DOM directly. It needs the same glyphs,
      // but other tools must only halve coordinates for a costume save.
      [fontHooks]: !!options.asString,
      asString: false,
      onExport(item, node, exportOptions) {
        node = options.onExport?.(item, node, exportOptions) || node;
        const font = item instanceof paper.PointText && fontFor(item.fontFamily);
        if (!font || !item.content.trim()) return node;
        const { content, fontSize, leading, justification, fontWeight } = item;
        const { pathData } = outlineFor(font, item);
        const data = {
          face: font.file,
          family: font.family.name,
          style: font.style,
          content,
          fontSize,
          leading,
          justification,
          fontWeight,
        };
        const strokeScale = pathData && item.hasStroke() ? uniformStrokeScale(item, item.matrix) : 0;
        exports.set(node, { data, pathData, strokeScale, item });
        return node;
      },
    });
    for (const [node, { data, pathData, strokeScale, item }] of exports) {
      const paperData = JSON.parse(node.getAttribute("data-paper-data") || "{}");
      paperData[metadataKey] = data;
      if (pathData && hooks.exportLabel?.(svg, node, item, paperData, pathData)) continue;
      const metadata = JSON.stringify(paperData);
      if (pathData) {
        const shape = document.createElementNS(svgNamespace, "path");
        for (const { name, value } of node.attributes) {
          if (!svgFontAttributes.has(name)) shape.setAttribute(name, value);
        }
        if (strokeScale) {
          // Scratch flattens SVG path transforms on import without scaling the stroke.
          const outline = new paper.CompoundPath({ insert: false, pathData });
          shape.setAttribute("d", outline.getPathData(item.matrix, options.precision));
          shape.removeAttribute("transform");
          shape.setAttribute("stroke-width", item.strokeWidth * strokeScale);
          if (item.dashArray.length) {
            shape.setAttribute("stroke-dasharray", item.dashArray.map((value) => value * strokeScale).join(","));
          }
          if (item.dashOffset) shape.setAttribute("stroke-dashoffset", item.dashOffset * strokeScale);
        } else {
          shape.setAttribute("d", pathData);
        }
        shape.setAttribute("data-paper-data", metadata);
        node.replaceWith(shape);
      } else {
        node.setAttribute("font-family", "Sans Serif");
        node.setAttribute("data-paper-data", metadata);
      }
    }
    return options.asString ? new XMLSerializer().serializeToString(svg) : svg;
  };

  function restoreText() {
    if (addon.self.disabled) return;
    const project = paper.project;
    const layer = project?.layers.find((item) => item.data.isPaintingLayer);
    for (const item of layer?.getItems({ match: hasSavedFont }) || []) {
      if (pendingRestore.has(item)) continue;
      const data = item.data[metadataKey];
      if (
        typeof data?.face !== "string" ||
        typeof data.content !== "string" ||
        !data.content.trim() ||
        !(Number.isFinite(data.fontSize) && data.fontSize > 0 && Number.isFinite(data.leading)) ||
        !["left", "center", "right"].includes(data.justification)
      ) {
        continue;
      }
      // An explicit font change discards this metadata while its old font may still be loading.
      const stillCurrent = () =>
        !addon.self.disabled && paper.project === project && item.isInserted() && item.data[metadataKey] === data;
      pendingRestore.add(item);
      savedFont(data)
        .then(async (font) => {
          if (!font || !stillCurrent()) return;
          await loadFont(font, data);
          if (!stillCurrent()) return;
          const weight = data.fontWeight === "bold" && font.bold ? "bold" : "normal";
          if (item instanceof paper.PointText && item.content === data.content) {
            // A missing glyph saved as Scratch text can be restored in place, even with its textarea open.
            item.fontFamily = font.name;
            item.fontWeight = weight;
            clearSavedFont(item);
            const tool = paper.tool;
            if (tool?.textBox === item && tool.mode === "TEXT_EDIT_MODE") tool.changeFont(font.name);
            return;
          }
          if (!(item instanceof paper.PathItem)) return;
          const matrix = recoverTextMatrix(paper, item, getOutline(font, data));
          if (!matrix) return;

          const hasStroke = item.hasStroke();
          const strokeScale = hasStroke ? uniformStrokeScale(item, item.matrix.inverted()?.append(matrix)) : 0;
          // Keep outlines whose stroke cannot be represented by a single text stroke width.
          if (hasStroke && !strokeScale) return;

          const text = new paper.PointText({ insert: false, content: data.content });
          text.style = item.style;
          // Scratch includes text stroke width in the SVG bounds even when the stroke has no color.
          text.strokeWidth = hasStroke ? item.strokeWidth / strokeScale : 0;
          if (hasStroke) {
            text.dashArray = item.dashArray.map((value) => value / strokeScale);
            text.dashOffset = item.dashOffset / strokeScale;
          }
          text.fontFamily = font.name;
          text.fontWeight = weight;
          text.fontSize = data.fontSize;
          text.leading = data.leading;
          text.justification = data.justification;
          text.matrix = matrix;
          text.opacity = item.opacity;
          text.blendMode = item.blendMode;
          text.locked = item.locked;
          text.visible = item.visible;
          text.name = item.name;
          const otherData = { ...item.data };
          delete otherData[metadataKey];
          text.data = otherData;
          if (hooks.restoreLabel?.(item, text)) return;
          text.insertAbove(item);
          text.selected = item.selected;
          item.remove();
          if (text.selected) paper.tool?.setSelectedItems?.();
        })
        .catch(() => {
          // An unavailable face or incompatible outline leaves the portable costume intact.
        })
        .finally(() => pendingRestore.delete(item));
    }
  }

  addon.tab.redux.addEventListener("statechanged", ({ detail: { action, prev, next } }) => {
    // SVG import snapshots after inserting its items. Opening Text can also retry an unavailable font.
    if (
      action.type === undoPrefix + "SNAPSHOT" ||
      action.type === undoPrefix + "UNDO" ||
      action.type === undoPrefix + "REDO" ||
      (next?.scratchPaint?.mode === "TEXT" && prev?.scratchPaint?.mode !== "TEXT")
    ) {
      restoreText();
    }
  });
  addon.self.addEventListener("reenabled", restoreText);
  restoreText();

  return (text) => {
    const font = fontFor(text?.fontFamily);
    return !!(font && fontLoaded(font, text) && text.content.trim() && !outlineFor(font, text).pathData);
  };
}
