const DEFAULT_FONT_SIZE = 40;
const LEADING_RATIO = 46.15 / DEFAULT_FONT_SIZE;
const DEFAULT_SIZE = { width: 480, height: 360 };

export function createTextToolScaler(addon, state, paper) {
  const patchedConstructors = new WeakSet();
  let baseZoom = null;
  let activationHookInstalled = false;
  const isPixelText = (tool) => state.enabled && !addon.self.disabled && tool.isBitmap;

  const getCanvasSize = () => {
    const outlineLayer = paper.project.layers.find((l) => l?.data?.isOutlineLayer);
    const rect = outlineLayer?.data?.artboardRect;
    if (rect) return { width: rect.width, height: rect.height };
    const bgBounds = paper.project.layers.find((l) => l?.bitmapBackground)?.bitmapBackground?.bounds;
    return bgBounds ? { width: bgBounds.width, height: bgBounds.height } : null;
  };

  const computeFontSize = () => {
    const size = getCanvasSize();
    const zoom = paper.view?.zoom || 1;
    if (!baseZoom && size && (size.width >= DEFAULT_SIZE.width || size.height >= DEFAULT_SIZE.height)) baseZoom = zoom;
    const sizeRatio = size ? Math.min(size.width / DEFAULT_SIZE.width, size.height / DEFAULT_SIZE.height) : 1;
    const scale = Math.min(1, Math.max(Math.min(sizeRatio, baseZoom ? baseZoom / zoom : 1 / zoom), 0.12));
    const scaled = DEFAULT_FONT_SIZE * scale;
    return Number.isFinite(scaled) && scaled > 0
      ? Math.max(Math.min(Math.round(scaled), DEFAULT_FONT_SIZE), 6)
      : DEFAULT_FONT_SIZE;
  };

  const applyGuideStyle = (guide, fontSize) => {
    if (!guide) return;
    const s = Math.max(0.4, Math.min(1, fontSize / DEFAULT_FONT_SIZE));
    guide.strokeWidth = s;
    guide.dashArray = [4 * s, 4 * s];
  };

  const patchTextTool = (tool) => {
    if (!tool) return;
    const ctor = tool.constructor;
    if (!ctor || patchedConstructors.has(ctor)) return;
    const origBegin = ctor.prototype.beginTextEdit;
    const origResize = typeof ctor.prototype.resizeGuide === "function" ? ctor.prototype.resizeGuide : null;
    if (typeof origBegin !== "function") return;

    ctor.prototype.beginTextEdit = function (textBox) {
      if (!isPixelText(this)) return origBegin.call(this, textBox);
      if (
        textBox &&
        Math.round(textBox.fontSize) === DEFAULT_FONT_SIZE &&
        !textBox.content &&
        !textBox.data?.saPixelArtTextScaled
      ) {
        const nextSize = computeFontSize();
        textBox.data = textBox.data || {};
        textBox.data.saPixelArtTextScaled = true;
        if (Math.round(nextSize) !== Math.round(textBox.fontSize)) {
          textBox.fontSize = nextSize;
          textBox.leading = nextSize * LEADING_RATIO;
          void textBox.bounds;
        }
      }
      const result = origBegin.call(this, textBox);
      setTimeout(() => {
        if (!isPixelText(this) || this.textBox !== textBox || !textBox?.data?.saPixelArtTextScaled) return;
        void textBox.bounds;
        void textBox.internalBounds;
        applyGuideStyle(this.guide, textBox.fontSize);
        paper.view?.update?.();
      }, 0);
      return result;
    };

    if (origResize) {
      ctor.prototype.resizeGuide = function (...args) {
        if (!isPixelText(this) || !this.textBox?.data?.saPixelArtTextScaled) return origResize.apply(this, args);
        // Bitmap and vector text share a constructor. Only change the static
        // padding while Scratch builds the guide for this pixel-mode text.
        const padding = Object.getOwnPropertyDescriptor(ctor, "TEXT_PADDING");
        const fontSize = this.textBox.fontSize;
        try {
          if (padding?.configurable) {
            const value = Math.max(2, Math.round((8 * fontSize) / DEFAULT_FONT_SIZE));
            Object.defineProperty(ctor, "TEXT_PADDING", { configurable: true, value });
          }
          const result = origResize.apply(this, args);
          applyGuideStyle(this.guide, fontSize);
          return result;
        } finally {
          if (padding?.configurable) Object.defineProperty(ctor, "TEXT_PADDING", padding);
        }
      };
    }

    patchedConstructors.add(ctor);
  };

  const onModeChanged = (mode) => {
    if (mode === "TEXT" || mode === "BIT_TEXT") patchTextTool(paper.tool);
  };

  const installActivationHook = () => {
    if (activationHookInstalled || !paper?.Tool) return;
    activationHookInstalled = true;
    const origActivate = paper.Tool.prototype.activate;
    paper.Tool.prototype.activate = function (...args) {
      const res = origActivate?.apply(this, args);
      try {
        const mode = addon.tab?.redux?.state?.scratchPaint?.mode;
        if (mode === "TEXT" || mode === "BIT_TEXT") patchTextTool(this);
      } catch {}
      return res;
    };
  };

  installActivationHook();
  patchTextTool(paper.tool);

  return { onModeChanged };
}
