import { getDefaultSize } from "./bitmap-size.js";

const EMPTY_COSTUME_MD5 = "cd21514d0531fdffb22204e0ec5ed84a.svg";

/** @typedef {import("./types.js").PixelArtState} PixelArtState */

async function canvasToAsset(storage, canvas) {
  const blob = await new Promise((r) => canvas.toBlob(r, "image/png"));
  const data = new Uint8Array(await blob.arrayBuffer());
  return storage.createAsset(storage.AssetType.ImageBitmap, storage.DataFormat.PNG, data, null, true);
}

async function halveAsset(storage, asset, costume) {
  const img = await createImageBitmap(new Blob([asset.data], { type: asset.assetType.contentType }));
  const w = Math.max(1, img.width >> 1);
  const h = Math.max(1, img.height >> 1);
  // Scratch bitmap costumes are stored at 2x resolution, so pre-halve imported
  // rasters here before creating the asset we hand back to the VM.
  const canvas = Object.assign(document.createElement("canvas"), { width: w, height: h });
  canvas.getContext("2d").drawImage(img, 0, 0, w, h);
  // Library costumes may have a custom origin. Scale it along with the
  // artwork, using the actual resized dimensions for odd-sized sources.
  const rotationCenterX = Math.round(((costume.rotationCenterX ?? img.width / 2) * w) / img.width);
  const rotationCenterY = Math.round(((costume.rotationCenterY ?? img.height / 2) * h) / img.height);
  img.close();
  return buildCostume(await canvasToAsset(storage, canvas), costume, { rotationCenterX, rotationCenterY });
}

function buildCostume(asset, costumeObj, extra = {}) {
  // Rebuild imported/blank bitmaps as Scratch bitmapResolution:2 costumes so
  // they match the storage format pixel mode expects.
  return {
    ...costumeObj,
    asset,
    assetId: asset.assetId,
    dataFormat: asset.dataFormat,
    md5ext: `${asset.assetId}.${asset.dataFormat}`,
    md5: `${asset.assetId}.${asset.dataFormat}`,
    bitmapResolution: 2,
    skinId: null,
    ...extra,
  };
}

/**
 * @param {PixelArtState} state
 */
export function wrapAddCostumeWait(addon, original, state) {
  return async function (md5ext, costumeObj = {}, targetId, optId) {
    if (addon.self.disabled) return original.call(this, md5ext, costumeObj, targetId, optId);

    const storage = this.runtime.storage;
    const ext = md5ext.split(".").pop().toLowerCase();
    const isBlank = [md5ext, costumeObj.md5, costumeObj.md5ext].includes(EMPTY_COSTUME_MD5);

    // Create blank bitmap instead of empty SVG
    if (isBlank && !targetId && addon.settings.get("autoBitmap")) {
      const { width: w, height: h } = getDefaultSize(addon);
      const canvas = Object.assign(document.createElement("canvas"), { width: w, height: h });
      const asset = await canvasToAsset(storage, canvas);
      const costume = buildCostume(asset, costumeObj, { rotationCenterX: w / 2, rotationCenterY: h / 2 });
      return original.call(this, costume.md5, costume, targetId, optId);
    }

    // autoBitmap is independent of pixel mode, but imported artwork should only
    // be resized while pixel mode is active.
    if (!state.enabled || ext === "svg") return original.call(this, md5ext, costumeObj, targetId, optId);

    // Scratch duplicates an existing costume with its skin intact. A fresh
    // upload of the same file should still be resized, regardless of its hash.
    if (typeof costumeObj.skinId === "number") return original.call(this, md5ext, costumeObj, targetId, optId);
    const loaded = costumeObj.asset || (await storage.load(storage.AssetType.ImageBitmap, md5ext.split(".")[0], ext));
    const costume = await halveAsset(storage, loaded, costumeObj);
    return original.call(this, costume.md5, costume, targetId, optId);
  };
}
