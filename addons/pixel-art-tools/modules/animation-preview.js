import { bindFloatingPanel } from "./floating-panel.js";
import { createElement as el } from "./create-element.js";

// Runs inside the bundled gif.js worker. Its color key normally makes the
// closest *used* color transparent, which can erase opaque artwork. Reserve
// an index after quantization and assign it from the source alpha instead.
function installGifTransparency(GIFEncoder) {
  const analyzePixels = GIFEncoder.prototype.analyzePixels;
  GIFEncoder.prototype.analyzePixels = function () {
    analyzePixels.call(this);
    const pixels = this.indexedPixels;
    const transparent = (i) => this.image[4 * i + 3] < 128;
    const counts = new Uint32Array(256);
    for (let i = 0; i < pixels.length; i++) {
      if (!transparent(i)) counts[pixels[i]]++;
    }
    const index = counts.indexOf(Math.min(...counts));
    // If all 256 colors are in use, merge the rarest into its nearest neighbor.
    let replacement;
    if (counts[index]) {
      this.usedEntry[index] = false;
      replacement = this.findClosestRGB(...this.colorTab.slice(index * 3, index * 3 + 3), true);
    }
    for (let i = 0; i < pixels.length; i++) {
      if (transparent(i)) pixels[i] = index;
      else if (pixels[i] === index) pixels[i] = replacement;
    }
    // gif.js also sets disposal to restore the background between frames.
    this.transparent = 0;
    this.transIndex = index;
  };
}

/** @typedef {import("./types.js").PixelArtState} PixelArtState */

/**
 * @param {PixelArtState} state
 */
export function createAnimationPreview(addon, state, msg, console) {
  let panel = null;
  let previewImg = null;
  let intervalId = null;
  let currentFrame = -1;
  let fps = 12;
  let exporting = false;
  let paused = false;
  let hidden = addon.settings.get("hideAnimationPreview");
  let rangeStart = null;
  let rangeEnd = null;

  let workerUrl;
  const getWorkerUrl = async () => {
    if (workerUrl) return workerUrl;
    const response = await fetch(addon.self.dir + "/../../../libraries/thirdparty/cs/gif.worker.js");
    if (!response.ok) throw new Error(`Could not load GIF worker (${response.status})`);
    // gif.js 0.2.0 is a Browserify bundle whose module 1 exports GIFEncoder.
    const source = [
      "const loadModule = ",
      await response.text(),
      "\n(",
      installGifTransparency.toString(),
      ")(loadModule(1));",
    ];
    workerUrl = URL.createObjectURL(new Blob(source, { type: "application/javascript" }));
    return workerUrl;
  };

  const getCostumeImages = () => [
    ...(document.querySelector("[class*='selector_list-area']")?.querySelectorAll("img[class*='sprite-image']") || []),
  ];

  const applyRange = (images) => {
    const start = Math.max(1, rangeStart || 1);
    const end = Math.min(images.length, Math.max(start, rangeEnd || images.length));
    return images.slice(start - 1, end);
  };

  const captureFrames = async () => {
    const images = applyRange(getCostumeImages()).filter((img) => img.naturalWidth && img.naturalHeight);
    if (!images.length) return [];
    const { naturalWidth: width, naturalHeight: height } = images[0];
    const canvas = el("canvas", { width, height });
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.imageSmoothingEnabled = false;
    return images.map((img) => {
      ctx.clearRect(0, 0, width, height);
      ctx.drawImage(img, 0, 0, width, height);
      // Pass RGBA directly. gif.js flattens canvas elements onto a background.
      return ctx.getImageData(0, 0, width, height);
    });
  };

  const exportGif = async () => {
    if (exporting || typeof GIF === "undefined") return;
    exporting = true;
    try {
      const frames = await captureFrames();
      if (!frames.length) return (exporting = false);
      const gif = new window.GIF({
        workers: 2,
        quality: 1,
        width: frames[0].width,
        height: frames[0].height,
        workerScript: await getWorkerUrl(),
      });
      frames.forEach((frame) => gif.addFrame(frame, { delay: Math.max(20, Math.round(1000 / fps)), copy: true }));
      gif.on("finished", (blob) => {
        const url = URL.createObjectURL(blob);
        el("a", { href: url, download: "animation.gif" }).click();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
        exporting = false;
      });
      gif.on("abort", () => (exporting = false));
      gif.render();
    } catch (e) {
      console.warn("GIF export failed", e);
      exporting = false;
    }
  };

  const updatePreview = () => {
    if (!panel || addon.self.disabled || panel.classList.contains("sa-pixel-art-hidden")) return;
    const images = applyRange(getCostumeImages());
    if (!images.length) return;
    currentFrame = (currentFrame + 1) % images.length;
    if (images[currentFrame]?.src && previewImg) previewImg.src = images[currentFrame].src;
  };

  const stopAnimation = () => intervalId && (clearInterval(intervalId), (intervalId = null));
  const startAnimation = () => (stopAnimation(), paused || (intervalId = setInterval(updatePreview, 1000 / fps)));
  const setFps = (v) => ((fps = Math.max(1, Math.min(60, v))), intervalId && startAnimation());

  const show = () => {
    if (!panel || hidden || addon.self.disabled || !state.enabled) return;
    panel.classList.remove("sa-pixel-art-hidden");
    if (!paused) startAnimation();
  };
  const hide = () => {
    panel?.classList.add("sa-pixel-art-hidden");
    stopAnimation();
  };

  const setupPanel = async () => {
    // The preview floats underneath the palette when both are visible, so wait
    // for the palette panel to exist before computing the preview's position.
    if (state.palettePanelReady) await state.palettePanelReady;

    panel = el("section", { className: "sa-pixel-art-animation sa-pixel-art-hidden" });
    addon.tab.displayNoneWhileDisabled(panel);

    // Header (draggable when floating)
    const header = el("header", { className: "sa-pixel-art-animation-header" }, [msg("animationPreview")]);
    panel.appendChild(header);

    // Preview image
    previewImg = el("img", {
      className: "sa-pixel-art-animation-preview",
      alt: msg("animationPreview"),
      onclick: exportGif,
    });

    // Play/pause toggle
    const toggleIcon = el("img", { alt: "", className: "sa-pixel-art-animation-toggle-icon", draggable: false });
    const toggleBtn = el("button", { type: "button", className: "sa-pixel-art-animation-toggle" }, [toggleIcon]);
    const updateToggle = () => {
      toggleIcon.src = `${addon.self.dir}/icons/${paused ? "play" : "pause"}.svg`;
      toggleBtn.title = toggleBtn.ariaLabel = msg(paused ? "animationPlay" : "animationPause");
      toggleBtn.dataset.paused = String(paused);
    };
    updateToggle();
    toggleBtn.onclick = (e) => (
      e.stopPropagation(),
      (paused = !paused),
      paused ? stopAnimation() : startAnimation(),
      updateToggle()
    );

    // Export button
    const exportBtn = el(
      "button",
      {
        type: "button",
        className: "sa-pixel-art-animation-export",
        onclick: (e) => (e.stopPropagation(), exportGif()),
      },
      [msg("animationExport")]
    );

    const previewWrapper = el("div", { className: "sa-pixel-art-animation-preview-wrap" }, [
      previewImg,
      toggleBtn,
      exportBtn,
    ]);
    panel.appendChild(previewWrapper);

    // FPS slider
    const tooltip = el("div", { className: "sa-pixel-art-animation-tooltip" });
    const fpsLabel = el("span", {}, ["FPS"]);
    const renderFps = (v) => (fpsLabel.title = tooltip.textContent = `${v} FPS`);
    const fpsSlider = el("input", {
      type: "range",
      min: "1",
      max: "30",
      value: String(fps),
      className: "sa-pixel-art-animation-slider",
    });
    renderFps(fps);
    fpsSlider.onpointerdown = () => ((tooltip.dataset.show = "true"), renderFps(+fpsSlider.value));
    fpsSlider.oninput = (e) => (setFps(+e.target.value), renderFps(+e.target.value));
    fpsSlider.onpointerup = fpsSlider.onpointerleave = (e) =>
      (!e.buttons || e.type === "pointerup") && delete tooltip.dataset.show;
    panel.appendChild(el("div", { className: "sa-pixel-art-animation-fps" }, [fpsLabel, fpsSlider, tooltip]));

    // Range controls
    const makeRangeInput = (setter) => {
      const input = el("input", {
        type: "number",
        min: "1",
        step: "1",
        placeholder: "",
        className: addon.tab.scratchClass("input_input-form", "input_input-small"),
      });
      input.onchange = () => {
        const val = input.value.trim();
        setter(val === "" ? null : Math.max(1, Math.floor(+val || 0)));
        if (val === "") input.value = "";
        currentFrame = -1;
        updatePreview();
      };
      return input;
    };
    const rangeRow = el("div", { className: "sa-pixel-art-animation-range", style: "display:none" }, [
      el("div", { className: "sa-pixel-art-animation-range-group" }, [
        el("span", { className: "sa-pixel-art-animation-range-label" }, [msg("animationRangeStart")]),
        makeRangeInput((v) => (rangeStart = v)),
      ]),
      el("div", { className: "sa-pixel-art-animation-range-group" }, [
        el("span", { className: "sa-pixel-art-animation-range-label" }, [msg("animationRangeEnd")]),
        makeRangeInput((v) => (rangeEnd = v)),
      ]),
    ]);
    const rangeToggle = el(
      "button",
      {
        type: "button",
        className: "sa-pixel-art-animation-range-toggle",
        ariaExpanded: "false",
        title: msg("animationRangeToggle"),
      },
      [
        el("img", {
          src: `${addon.self.dir}/icons/range-toggle.svg`,
          alt: "",
          className: "sa-pixel-art-animation-range-icon",
        }),
      ]
    );
    rangeToggle.onclick = () => {
      const open = rangeRow.style.display !== "flex";
      rangeRow.style.display = open ? "flex" : "none";
      rangeToggle.classList.toggle("sa-expanded", open);
      rangeToggle.ariaExpanded = String(open);
    };
    const rangeWrapper = el("div", { className: "sa-pixel-art-animation-range-wrapper" }, [rangeRow, rangeToggle]);
    panel.appendChild(rangeWrapper);

    state.animationPanel = panel;
    show();

    // A hidden palette has zero height. Measure it again when pixel mode
    // reveals it, without moving a preview the user has dragged elsewhere.
    const palette = state.palettePanel;
    const positionBelowPalette = () => {
      if (panel.style.left !== "auto") return;
      const floating = palette.dataset.floating === "true" && palette.parentElement === panel.parentElement;
      panel.style.top = `${floating ? palette.offsetTop + palette.offsetHeight + 10 : 10}px`;
    };
    new ResizeObserver(positionBelowPalette).observe(palette);
    const updateFloat = () => {
      const host = document.querySelector("[class*='paper-canvas_paper-canvas']")?.parentElement;
      if (!host) return;
      panel.dataset.floating = "true";
      if (panel.parentElement !== host) host.appendChild(panel);
      Object.assign(panel.style, { right: "10px", left: "auto" });
      positionBelowPalette();
    };
    bindFloatingPanel(addon, panel, header, updateFloat);
    updateFloat();

    while (true) {
      // Seen elements are shared across this addon's waiters. Watch the canvas
      // so this loop does not compete with the palette for the mode selector.
      await addon.tab.waitForElement("[class*='paper-canvas_paper-canvas']", {
        markAsSeen: true,
        reduxEvents: [
          "scratch-gui/navigation/ACTIVATE_TAB",
          "scratch-gui/targets/UPDATE_TARGET_LIST",
          "scratch-paint/formats/CHANGE_FORMAT",
        ],
        reduxCondition: (store) =>
          store.scratchGui.editorTab.activeTabIndex === 1 && !store.scratchGui.mode.isPlayerOnly,
      });
      updateFloat();
      state.enabled ? show() : hide();
    }
  };

  addon.settings.addEventListener("change", () => {
    const next = addon.settings.get("hideAnimationPreview");
    if (next !== hidden) {
      hidden = next;
      hidden ? hide() : show();
    }
  });

  return { setupPanel, show, hide };
}
