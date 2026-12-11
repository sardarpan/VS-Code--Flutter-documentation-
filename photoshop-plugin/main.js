const { app, core, action, constants } = require("photoshop");
const uxp = require("uxp");
const { entrypoints } = uxp;
const fs = uxp.storage.localFileSystem;

const ASM_TPL_TOKEN_KEY = "asm2_tpl_folder_token_v1";
const ASM_TPL_NAME_KEY = "asm2_tpl_folder_name_v1";
const ASM_TPL_TOKENS_LIST_KEY = "asm2_tpl_folders_list_v2";
const ASM_USED_TPLS_KEY = "asm2_used_templates_v1";
const EXPORT_FOLDER_TOKEN_KEY = "asm2_export_folder_token_v1";
const EXPORT_FOLDER_NAME_KEY = "asm2_export_folder_name_v1";

const BORDER_COLORS = {
  white: { red: 255, green: 255, blue: 255 },
  gold:  { red: 212, green: 175, blue: 55 },
  cream: { red: 255, green: 248, blue: 231 },
  black: { red: 20,  green: 20,  blue: 20 }
};

let activeModalCommand = null;
let rulerUnitsSetDone = false;

function setStatus(msg, isError = false) {
  const el = document.getElementById("statusBar");
  if (!el) return;
  el.textContent = msg;
  el.className = isError ? "status error" : "status";
}

function numVal(v) {
  return typeof v === "object" && v !== null && "_value" in v ? v._value : Number(v);
}

function getBoundsPx(layer) {
  const b = layer.boundsNoEffects || layer.bounds;
  const left = numVal(b.left);
  const top = numVal(b.top);
  const right = numVal(b.right);
  const bottom = numVal(b.bottom);
  return {
    left,
    top,
    right,
    bottom,
    width: Math.max(1, right - left),
    height: Math.max(1, bottom - top),
    cx: (left + right) / 2,
    cy: (top + bottom) / 2
  };
}

function safeReportProgress(executionControl, valueZeroToOne, commandName) {
  try {
    if (executionControl && typeof executionControl.reportProgress === "function") {
      executionControl.reportProgress(
        commandName ? { value: valueZeroToOne, commandName } : { value: valueZeroToOne }
      );
    }
  } catch (_) {}
}

async function selectLayerById(layerId) {
  await action.batchPlay(
    [
      {
        _obj: "select",
        _target: [{ _ref: "layer", _id: layerId }],
        makeVisible: false
      }
    ],
    {}
  );
}

async function isLayerClipped(layerId) {
  const res = await action.batchPlay(
    [
      {
        _obj: "get",
        _target: [
          { _ref: "property", _property: "group" },
          { _ref: "layer", _id: layerId }
        ]
      }
    ],
    {}
  );
  return !!(res && res[0] && res[0].group);
}

async function setClippingMask(layerId, enable) {
  const currentlyClipped = await isLayerClipped(layerId);
  if (currentlyClipped === enable) return;
  await selectLayerById(layerId);
  await action.batchPlay(
    [
      {
        _obj: enable ? "groupEvent" : "ungroup",
        _target: [{ _ref: "layer", _enum: "ordinal", _value: "targetEnum" }]
      }
    ],
    {}
  );
}

async function fitLayerToBox(layer, targetBox, bleedFactor = 1.0, fitMode = "fill") {
  const cur = getBoundsPx(layer);
  if (cur.width <= 0 || cur.height <= 0) return;

  const scaleX = (targetBox.width / cur.width) * 100 * bleedFactor;
  const scaleY = (targetBox.height / cur.height) * 100 * bleedFactor;
  const finalScale = fitMode === "inside" ? Math.min(scaleX, scaleY) : Math.max(scaleX, scaleY);

  await selectLayerById(layer.id);
  if (Math.abs(finalScale - 100) > 0.05) {
    await layer.scale(finalScale, finalScale);
  }

  const after = getBoundsPx(layer);
  const dx = targetBox.cx - after.cx;
  const dy = targetBox.cy - after.cy;
  if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
    await layer.translate(dx, dy);
  }
}

async function rotateLayerSafely(layer, angleDeg) {
  const norm = ((angleDeg % 360) + 360) % 360;
  if (!layer || norm === 0) return;
  const signedDeg = norm > 180 ? norm - 360 : norm;
  await selectLayerById(layer.id);
  try {
    await layer.rotate(signedDeg);
  } catch (_) {
    await action.batchPlay(
      [
        {
          _obj: "transform",
          _target: [{ _ref: "layer", _enum: "ordinal", _value: "targetEnum" }],
          freeTransformCenterState: { _enum: "quadCenterState", _value: "QCSAverage" },
          angle: { _unit: "angleUnit", _value: signedDeg }
        }
      ],
      { dialogOptions: "dontDisplay" }
    );
  }
}

async function setRulerUnitsInches() {
  if (rulerUnitsSetDone) return;
  try {
    await action.batchPlay(
      [
        {
          _obj: "set",
          _target: [
            { _ref: "property", _property: "unitsPrefs" },
            { _ref: "application", _enum: "ordinal", _value: "targetEnum" }
          ],
          to: {
            _obj: "unitsPrefs",
            rulerUnits: { _enum: "rulerUnits", _value: "rulerInches" }
          },
          _options: { dialogOptions: "dontDisplay" }
        }
      ],
      {}
    );
    rulerUnitsSetDone = true;
  } catch (_) {}
}

/* =========================================================
 * 1. SHEET CREATION + QUICK TOOLS (FIT, SWAP, BG, CUTOUT, ROTATE)
 * ========================================================= */
function buildNewDocDescriptor(docName, widthIn, heightIn, dpi, addGuides) {
  const cmds = [
    {
      _obj: "make",
      new: {
        _obj: "document",
        name: docName,
        artboard: false,
        autoPromoteBackgroundLayer: false,
        mode: { _class: "RGBColorMode" },
        width: { _unit: "distanceUnit", _value: widthIn * 72 },
        height: { _unit: "distanceUnit", _value: heightIn * 72 },
        resolution: { _unit: "densityUnit", _value: dpi },
        pixelScaleFactor: 1.0,
        fill: { _enum: "fill", _value: "white" },
        depth: 8,
        profile: "sRGB IEC61966-2.1"
      }
    }
  ];

  if (addGuides) {
    const widthPx = widthIn * dpi;
    const heightPx = heightIn * dpi;
    const marginPx = 0.25 * dpi;
    const makeGuide = (orientation, pos) => ({
      _obj: "make",
      new: {
        _obj: "guide",
        position: { _unit: "pixelsUnit", _value: pos },
        orientation: { _enum: "orientation", _value: orientation }
      }
    });
    if (Math.max(widthIn, heightIn) / Math.min(widthIn, heightIn) >= 2.1) {
      cmds.push(makeGuide("vertical", widthPx / 2));
    }
    cmds.push(
      makeGuide("vertical", marginPx),
      makeGuide("vertical", widthPx - marginPx),
      makeGuide("horizontal", marginPx),
      makeGuide("horizontal", heightPx - marginPx)
    );
  }
  return cmds;
}

async function createAlbumSheet(widthIn, heightIn, dpi = 200) {
  if (activeModalCommand) {
    return setStatus(`Pehle "${activeModalCommand}" complete karein.`, true);
  }
  const chk = document.getElementById("chkGuides");
  const addGuides = chk ? !!chk.checked : true;
  const docName = `Sheet_${heightIn}x${widthIn}_${dpi}DPI`;

  activeModalCommand = `Blank Sheet ${heightIn}x${widthIn}`;
  try {
    await core.executeAsModal(
      async () => {
        await setRulerUnitsInches();
        await action.batchPlay(buildNewDocDescriptor(docName, widthIn, heightIn, dpi, addGuides), {});
      },
      { commandName: `Create ${heightIn}x${widthIn} Blank Sheet` }
    );
    setStatus(`Created ${heightIn}×${widthIn} Inches (${dpi} DPI) blank sheet!`);
  } catch (err) {
    setStatus(`Sheet error: ${err.message}`, true);
  } finally {
    activeModalCommand = null;
  }
}

async function resolveClippedPair(layer) {
  const siblings = layer.parent ? layer.parent.layers : app.activeDocument.layers;
  const idx = siblings.findIndex((l) => l.id === layer.id);
  if (idx < 0) return { photo: layer, frame: null };

  const clipped = await isLayerClipped(layer.id);
  if (clipped) {
    for (let i = idx + 1; i < siblings.length; i++) {
      const sibClipped = await isLayerClipped(siblings[i].id);
      if (!sibClipped) {
        return { photo: layer, frame: siblings[i] };
      }
    }
    return { photo: layer, frame: null };
  }

  if (idx > 0) {
    const above = siblings[idx - 1];
    const aboveClipped = await isLayerClipped(above.id);
    if (aboveClipped) {
      return { photo: above, frame: layer };
    }
  }
  return { photo: layer, frame: null };
}

async function fitSelectedToFrame(fitMode = "fill") {
  const doc = app.activeDocument;
  if (!doc) return setStatus("Pehle koi album sheet kholein.", true);
  const sel = doc.activeLayers;
  if (!sel || sel.length === 0) {
    return setStatus("Kam se kam 1 photo ya frame layer select karein.", true);
  }

  let fittedCount = 0;
  try {
    await core.executeAsModal(
      async () => {
        const seenPhotos = new Set();
        for (const layer of sel) {
          let photoLayer = null;
          let frameLayer = null;
          const pair = await resolveClippedPair(layer);
          if (pair && pair.photo && pair.frame) {
            photoLayer = pair.photo;
            frameLayer = pair.frame;
          } else {
            const siblings = layer.parent ? layer.parent.layers : doc.layers;
            const idx = siblings.findIndex((l) => l.id === layer.id);
            if (idx >= 0 && idx + 1 < siblings.length) {
              photoLayer = layer;
              frameLayer = siblings[idx + 1];
            }
          }
          if (!photoLayer || !frameLayer || seenPhotos.has(photoLayer.id)) continue;
          seenPhotos.add(photoLayer.id);

          const frameBox = getBoundsPx(frameLayer);
          await setClippingMask(photoLayer.id, true);
          await fitLayerToBox(photoLayer, frameBox, fitMode === "fill" ? 1.005 : 1.0, fitMode);
          fittedCount++;
        }
      },
      { commandName: "Fit Photo to Frame" }
    );
    setStatus(`${fittedCount} photo frame mein fit ho gaya!`);
  } catch (err) {
    setStatus(`Fit error: ${err.message}`, true);
  }
}

async function swapSelectedPhotos() {
  const doc = app.activeDocument;
  if (!doc) return setStatus("Pehle koi album sheet kholein.", true);
  const sel = doc.activeLayers;
  if (!sel || sel.length !== 2) {
    return setStatus("Swap ke liye theek 2 photo layers (ya 2 frames) select karein.", true);
  }

  const selA = sel[0];
  const selB = sel[1];
  try {
    await core.executeAsModal(
      async () => {
        const pairA = await resolveClippedPair(selA);
        const pairB = await resolveClippedPair(selB);

        if (pairA.frame && pairB.frame && pairA.frame.id !== pairB.frame.id) {
          const photoA = pairA.photo;
          const frameA = pairA.frame;
          const photoB = pairB.photo;
          const frameB = pairB.frame;
          const boxA = getBoundsPx(frameA);
          const boxB = getBoundsPx(frameB);

          await setClippingMask(photoA.id, false);
          await setClippingMask(photoB.id, false);
          await photoA.move(frameB, constants.ElementPlacement.PLACEBEFORE);
          await photoB.move(frameA, constants.ElementPlacement.PLACEBEFORE);
          await setClippingMask(photoA.id, true);
          await setClippingMask(photoB.id, true);
          await fitLayerToBox(photoA, boxB, 1.005);
          await fitLayerToBox(photoB, boxA, 1.005);
          return;
        }

        const boxA = getBoundsPx(selA);
        const boxB = getBoundsPx(selB);
        await fitLayerToBox(selA, boxB, 1.0);
        await fitLayerToBox(selB, boxA, 1.0);
      },
      { commandName: "Swap 2 Photos (Clipping Mask)" }
    );
    setStatus("Dono photos Clipping Mask ke saath swap aur fit ho gaye!");
  } catch (err) {
    setStatus(`Swap error: ${err.message}`, true);
  }
}

async function convertToSheetBackground(mode = "blur") {
  const doc = app.activeDocument;
  if (!doc) return setStatus("Pehle koi album sheet kholein.", true);
  const sel = doc.activeLayers;
  if (!sel || sel.length !== 1) {
    return setStatus("Background banane ke liye 1 photo layer select karein.", true);
  }

  const origLayer = sel[0];
  if (origLayer.isBackgroundLayer) {
    return setStatus("Ye pehle se Background layer hai. Koi photo layer select karein.", true);
  }

  try {
    await core.executeAsModal(
      async () => {
        const layer = await origLayer.duplicate();
        if (!layer) throw new Error("Layer duplicate nahi ho payi");
        await setClippingMask(layer.id, false);

        const rootLayers = doc.layers;
        let anchorLayer = rootLayers[rootLayers.length - 1];
        if (rootLayers.length >= 2) {
          for (let i = rootLayers.length - 1; i >= 0; i--) {
            const candidate = rootLayers[i];
            if (candidate.id === layer.id) continue;
            if (candidate.isBackgroundLayer || (candidate.name && candidate.name.startsWith("Sheet_BG_"))) {
              anchorLayer = candidate;
            } else {
              break;
            }
          }
        }
        if (anchorLayer && anchorLayer.id !== layer.id) {
          await layer.move(anchorLayer, constants.ElementPlacement.PLACEBEFORE);
        }

        const cleanOrigName = (origLayer.name || "Photo").replace(/^Sheet_BG_/, "");
        layer.name = `Sheet_BG_${cleanOrigName}`;

        const docW = numVal(doc.width);
        const docH = numVal(doc.height);
        const canvasBox = { left: 0, top: 0, right: docW, bottom: docH, width: docW, height: docH, cx: docW / 2, cy: docH / 2 };

        await fitLayerToBox(layer, canvasBox, 1.005);
        await selectLayerById(layer.id);

        if (mode === "blur") {
          if (layer.kind !== "smartObject") {
            await action.batchPlay([{ _obj: "newPlacedLayer" }], {});
          }
          await action.batchPlay(
            [{ _obj: "gaussianBlur", radius: { _unit: "pixelsUnit", _value: 25 } }],
            {}
          );
        }
      },
      { commandName: "Blur Sheet Background" }
    );
    setStatus("Selected photo Soft Blur Sheet Background ban gaya!");
  } catch (err) {
    setStatus(`Background error: ${err.message}`, true);
  }
}

async function runAiCutoutRemoveBg() {
  const doc = app.activeDocument;
  if (!doc) return setStatus("Pehle koi photo ya sheet kholein.", true);
  if (activeModalCommand) {
    return setStatus(`Pehle "${activeModalCommand}" complete karein.`, true);
  }
  try {
    setStatus("Cutout ban raha hai (first time AI load me kuch seconds lag sakte hain)...");
    activeModalCommand = "AI Cutout";
    await core.executeAsModal(async (executionControl) => {
      safeReportProgress(executionControl, 0.3, "Removing Background...");
      await action.batchPlay([{ _obj: "removeBackground", _options: { dialogOptions: "dontDisplay" } }], {});
      safeReportProgress(executionControl, 1.0, "Done");
    }, { commandName: "AI Cutout (Remove Background)" });
    setStatus("Cutout complete (Background remove ho gaya)!");
  } catch (err) {
    setStatus(`Cutout error: ${err.message}`, true);
  } finally {
    activeModalCommand = null;
  }
}

async function rotateActivePhotoOrDoc(angleDeg) {
  const doc = app.activeDocument;
  if (!doc) return setStatus("Pehle koi photo ya file kholein.", true);
  try {
    await core.executeAsModal(
      async () => {
        try {
          await doc.rotate(angleDeg);
        } catch (_) {
          await action.batchPlay(
            [
              {
                _obj: "rotateEvent",
                _target: [{ _ref: "document", _enum: "ordinal", _value: "first" }],
                angle: { _unit: "angleUnit", _value: angleDeg }
              }
            ],
            {}
          );
        }
      },
      { commandName: angleDeg < 0 ? "Rotate File Left 90°" : "Rotate File Right 90°" }
    );
    setStatus(angleDeg < 0 ? "Poori file Left 90° rotate ho gayi!" : "Poori file Right 90° rotate ho gayi!");
  } catch (err) {
    setStatus(`Rotate error: ${err.message}`, true);
  }
}

/* =========================================================
 * 2. BORDER & SHADOW + SOFT EDGE / OVAL / CUSTOM MASKS
 * ========================================================= */
let selectedBorderColorKey = "white";

function getSelectedBorderColorKey() {
  return BORDER_COLORS[selectedBorderColorKey] ? selectedBorderColorKey : "white";
}

async function stripLayerStylesById(layerId) {
  if (!layerId) return;
  try {
    await selectLayerById(layerId);
    await action.batchPlay(
      [
        {
          _obj: "disableLayerFX",
          _target: [{ _ref: "layer", _enum: "ordinal", _value: "targetEnum" }]
        },
        {
          _obj: "clearAll",
          _target: [
            { _ref: "property", _property: "layerEffects" },
            { _ref: "layer", _enum: "ordinal", _value: "targetEnum" }
          ]
        }
      ],
      { dialogOptions: "dontDisplay" }
    );
  } catch (_) {}
}

async function applyBorderAndShadow(includeBorder, includeShadow) {
  const doc = app.activeDocument;
  if (!doc) return setStatus("Pehle koi album sheet kholein.", true);
  const sel = doc.activeLayers;
  if (!sel || sel.length === 0) {
    return setStatus("Kam se kam 1 layer/frame select karein.", true);
  }

  const sizeEl = document.getElementById("numBorderSize");
  const borderPx = Math.max(1, parseInt(sizeEl ? sizeEl.value : "12", 10) || 12);
  const colorKey = getSelectedBorderColorKey();
  const rgb = BORDER_COLORS[colorKey] || BORDER_COLORS.white;
  const styleLabel = includeBorder && includeShadow ? "Border + Shadow" : includeBorder ? "Border Only" : "Shadow Only";

  const layerEffects = {
    _obj: "layerEffects",
    scale: { _unit: "percentUnit", _value: 100 }
  };

  if (includeBorder) {
    layerEffects.frameFX = {
      _obj: "frameFX",
      enabled: true,
      present: true,
      showInDialog: true,
      style: { _enum: "frameStyle", _value: "insetFrame" },
      paintType: { _enum: "frameFill", _value: "solidColor" },
      mode: { _enum: "blendMode", _value: "normal" },
      opacity: { _unit: "percentUnit", _value: 100 },
      size: { _unit: "pixelsUnit", _value: borderPx },
      color: { _obj: "RGBColor", red: rgb.red, grain: rgb.green, blue: rgb.blue },
      overprint: false
    };
  }

  if (includeShadow) {
    layerEffects.dropShadow = {
      _obj: "dropShadow",
      enabled: true,
      present: true,
      showInDialog: true,
      mode: { _enum: "blendMode", _value: "multiply" },
      color: { _obj: "RGBColor", red: 0, grain: 0, blue: 0 },
      opacity: { _unit: "percentUnit", _value: 45 },
      useGlobalAngle: true,
      localLightingAngle: { _unit: "angleUnit", _value: 120 },
      distance: { _unit: "pixelsUnit", _value: 10 },
      chokeMatte: { _unit: "pixelsUnit", _value: 0 },
      blur: { _unit: "pixelsUnit", _value: 24 },
      noise: { _unit: "percentUnit", _value: 0 },
      antiAlias: false,
      layerConceals: true
    };
  }

  try {
    let appliedCount = 0;
    await core.executeAsModal(
      async () => {
        const targetIds = [];
        const seen = new Set();
        for (const layer of sel) {
          let targetLayer = layer;
          const clipped = await isLayerClipped(layer.id);
          if (clipped) {
            const pair = await resolveClippedPair(layer);
            if (pair && pair.frame) targetLayer = pair.frame;
          }
          if (targetLayer && !seen.has(targetLayer.id)) {
            seen.add(targetLayer.id);
            targetIds.push(targetLayer.id);
          }
        }

        for (const id of targetIds) {
          await selectLayerById(id);
          await action.batchPlay(
            [
              {
                _obj: "set",
                _target: [
                  { _ref: "property", _property: "layerEffects" },
                  { _ref: "layer", _enum: "ordinal", _value: "targetEnum" }
                ],
                to: layerEffects
              }
            ],
            {}
          );
          appliedCount++;
        }
      },
      { commandName: styleLabel }
    );
    setStatus(`${appliedCount} frame/layer par ${styleLabel} lag gaya!`);
  } catch (err) {
    setStatus(`Style error: ${err.message}`, true);
  }
}

async function clearLayerStyle() {
  const doc = app.activeDocument;
  if (!doc) return setStatus("Pehle koi album sheet kholein.", true);
  const sel = doc.activeLayers;
  if (!sel || sel.length === 0) return setStatus("Layer select karein.", true);

  try {
    let clearedCount = 0;
    await core.executeAsModal(
      async () => {
        const targetIds = [];
        const seen = new Set();
        for (const layer of sel) {
          let targetLayer = layer;
          const clipped = await isLayerClipped(layer.id);
          if (clipped) {
            const pair = await resolveClippedPair(layer);
            if (pair && pair.frame) targetLayer = pair.frame;
          }
          if (targetLayer && !seen.has(targetLayer.id)) {
            seen.add(targetLayer.id);
            targetIds.push(targetLayer.id);
          }
        }
        for (const id of targetIds) {
          await stripLayerStylesById(id);
          clearedCount++;
        }
      },
      { commandName: "Clear Layer Style" }
    );
    setStatus(`${clearedCount} frame/layer se Border/Shadow hata diya gaya!`);
  } catch (err) {
    setStatus(`Clear style error: ${err.message}`, true);
  }
}

async function deleteLayerMaskIfPresent(layerId) {
  await selectLayerById(layerId);
  try {
    await action.batchPlay(
      [
        {
          _obj: "delete",
          _target: [{ _ref: "channel", _enum: "channel", _value: "mask" }]
        }
      ],
      { dialogOptions: "dontDisplay" }
    );
  } catch (_) {}
}

async function deselectSelectionSafe() {
  try {
    await action.batchPlay(
      [
        {
          _obj: "set",
          _target: [{ _ref: "channel", _property: "selection" }],
          to: { _enum: "ordinal", _value: "none" }
        }
      ],
      { dialogOptions: "dontDisplay" }
    );
  } catch (_) {}
}

async function revealSelectionAsLayerMask(targetLayerId) {
  await selectLayerById(targetLayerId);
  await action.batchPlay(
    [
      {
        _obj: "make",
        new: { _class: "channel" },
        at: { _ref: "channel", _enum: "channel", _value: "mask" },
        using: { _enum: "userMaskEnabled", _value: "revealSelection" }
      }
    ],
    { dialogOptions: "dontDisplay" }
  );
}

async function fitPlacedMaskToBox(placedLayer, box) {
  const cur = getBoundsPx(placedLayer);
  const sx = (box.width / Math.max(1, cur.width)) * 100;
  const sy = (box.height / Math.max(1, cur.height)) * 100;
  await selectLayerById(placedLayer.id);
  if (Math.abs(sx - 100) > 0.1 || Math.abs(sy - 100) > 0.1) {
    await placedLayer.scale(sx, sy);
  }
  const after = getBoundsPx(placedLayer);
  const dx = box.cx - after.cx;
  const dy = box.cy - after.cy;
  if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
    await placedLayer.translate(dx, dy);
  }
}

async function getClippedAboveLayerIds(baseLayer) {
  if (!baseLayer) return [];
  const siblings = baseLayer.parent ? baseLayer.parent.layers : app.activeDocument.layers;
  const idx = siblings.findIndex((l) => l.id === baseLayer.id);
  if (idx <= 0) return [];
  const clippedIds = [];
  for (let i = idx - 1; i >= 0; i--) {
    const sib = siblings[i];
    if (!sib) break;
    if (await isLayerClipped(sib.id)) {
      clippedIds.push(sib.id);
    } else {
      break;
    }
  }
  return clippedIds;
}

async function applySoftEdgeMaskUnified(mode = "softBox", customMask = null) {
  const doc = app.activeDocument;
  if (!doc) return setStatus("Pehle koi photo ya sheet kholein.", true);
  const sel = doc.activeLayers || [];
  if (sel.length === 0) {
    return setStatus("Mask ke liye kam se kam 1 photo ya frame layer select karein.", true);
  }

  const modeLabel =
    mode === "ovalSoft"
      ? "Oval Soft Mask"
      : mode === "custom"
      ? `Custom Mask${customMask && customMask.label ? ` (${customMask.label})` : ""}`
      : "Soft Edge Mask";

  let maskedCount = 0;
  try {
    await core.executeAsModal(
      async (executionControl) => {
        const hostControl = executionControl && executionControl.hostControl;
        let maskSuspension = null;
        if (hostControl && doc) {
          try {
            maskSuspension = await hostControl.suspendHistory({
              documentID: doc.id,
              name: modeLabel
            });
          } catch (_) {}
        }

        try {
          const docW = numVal(doc.width);
          const docH = numVal(doc.height);
          const resolvedTargets = [];
          const seenIds = new Set();

          for (let i = 0; i < sel.length; i++) {
            const orig = sel[i];
            if (!orig) continue;
            const pair = await resolveClippedPair(orig);
            const targetLayer = pair && pair.frame ? pair.frame : orig;
            if (!targetLayer || seenIds.has(targetLayer.id)) continue;
            seenIds.add(targetLayer.id);

            const styleIds = [targetLayer.id];
            if (orig.id !== targetLayer.id) styleIds.push(orig.id);
            if (pair && pair.photo && pair.photo.id !== targetLayer.id && pair.photo.id !== orig.id) {
              styleIds.push(pair.photo.id);
            }
            resolvedTargets.push({ targetId: targetLayer.id, origId: orig.id, styleIds });
          }

          for (let i = 0; i < resolvedTargets.length; i++) {
            const entry = resolvedTargets[i];
            await selectLayerById(entry.targetId);
            let layer = app.activeDocument.activeLayers[0];
            if (!layer) continue;

            if (layer.isBackgroundLayer) {
              await action.batchPlay(
                [
                  {
                    _obj: "set",
                    _target: [{ _ref: "layer", _property: "background" }],
                    to: { _obj: "layer", name: "Photo" }
                  }
                ],
                {}
              );
              layer = app.activeDocument.activeLayers[0];
              if (!layer) continue;
              entry.targetId = layer.id;
            }

            const clippedAboveIds = await getClippedAboveLayerIds(layer);

            for (let s = 0; s < entry.styleIds.length; s++) {
              await stripLayerStylesById(entry.styleIds[s]);
            }

            await deleteLayerMaskIfPresent(entry.targetId);
            await selectLayerById(entry.targetId);
            layer = app.activeDocument.activeLayers[0];
            if (!layer) continue;

            const b = getBoundsPx(layer);
            let clampL = Math.max(0, b.left);
            let clampT = Math.max(0, b.top);
            let clampR = Math.min(docW, b.right);
            let clampB = Math.min(docH, b.bottom);
            if (clampR - clampL < 20 || clampB - clampT < 20) {
              clampL = b.left;
              clampT = b.top;
              clampR = b.right;
              clampB = b.bottom;
            }
            const visW = Math.max(1, clampR - clampL);
            const visH = Math.max(1, clampB - clampT);
            if (visW < 20 || visH < 20) continue;

            if (mode === "custom" && customMask && customMask.token) {
              const placeAnchorId =
                clippedAboveIds.length > 0 ? clippedAboveIds[clippedAboveIds.length - 1] : entry.targetId;
              await selectLayerById(placeAnchorId);

              await action.batchPlay(
                [
                  {
                    _obj: "placeEvent",
                    null: { _path: customMask.token, _kind: "local" },
                    freeTransformCenterState: { _enum: "quadCenterState", _value: "QCSAverage" },
                    offset: {
                      _obj: "offset",
                      horizontal: { _unit: "pixelsUnit", _value: 0 },
                      vertical: { _unit: "pixelsUnit", _value: 0 }
                    }
                  }
                ],
                { dialogOptions: "dontDisplay" }
              );

              const placedMask = app.activeDocument.activeLayers[0];
              if (!placedMask) continue;

              const targetBox = {
                left: clampL,
                top: clampT,
                right: clampR,
                bottom: clampB,
                width: visW,
                height: visH,
                cx: (clampL + clampR) / 2,
                cy: (clampT + clampB) / 2
              };
              await fitPlacedMaskToBox(placedMask, targetBox);
              await selectLayerById(placedMask.id);

              if (customMask.isOpaqueFile) {
                try {
                  await action.batchPlay(
                    [
                      {
                        _obj: "rasterizeLayer",
                        _target: [{ _ref: "layer", _enum: "ordinal", _value: "targetEnum" }]
                      }
                    ],
                    { dialogOptions: "dontDisplay" }
                  );
                } catch (_) {}
                await action.batchPlay(
                  [
                    {
                      _obj: "set",
                      _target: [{ _ref: "channel", _property: "selection" }],
                      to: { _ref: "channel", _enum: "channel", _value: "RGB" }
                    },
                    { _obj: "inverse" }
                  ],
                  { dialogOptions: "dontDisplay" }
                );
              } else {
                await action.batchPlay(
                  [
                    {
                      _obj: "set",
                      _target: [{ _ref: "channel", _property: "selection" }],
                      to: { _ref: "channel", _enum: "channel", _value: "transparencyEnum" }
                    }
                  ],
                  { dialogOptions: "dontDisplay" }
                );
              }

              await placedMask.delete();
              await revealSelectionAsLayerMask(entry.targetId);

              if (customMask.isOpaqueFile) {
                try {
                  await action.batchPlay(
                    [
                      {
                        _obj: "levels",
                        presetKind: { _enum: "presetKindType", _value: "presetKindCustom" },
                        adjustment: [
                          {
                            _obj: "levelsAdjustment",
                            channel: { _ref: "channel", _enum: "channel", _value: "mask" },
                            input: [15, 160],
                            gamma: 1.35
                          }
                        ]
                      }
                    ],
                    { dialogOptions: "dontDisplay" }
                  );
                } catch (_) {}
              }

              await deselectSelectionSafe();
              for (let c = 0; c < clippedAboveIds.length; c++) {
                await setClippingMask(clippedAboveIds[c], true);
              }
              try {
                await selectLayerById(entry.origId || entry.targetId);
              } catch (_) {}

              maskedCount++;
              continue;
            }

            const isOval = mode === "ovalSoft";
            const inset = isOval
              ? Math.max(16, Math.min(160, Math.round(Math.min(visW, visH) * 0.08)))
              : Math.max(12, Math.min(140, Math.round(Math.min(visW, visH) * 0.065)));
            const featherRadius = isOval
              ? Math.max(12, Math.round(inset * 0.72))
              : Math.max(12, Math.round(inset * 0.85));

            await action.batchPlay(
              [
                {
                  _obj: "set",
                  _target: [{ _ref: "channel", _property: "selection" }],
                  to: {
                    _obj: isOval ? "ellipse" : "rectangle",
                    top: { _unit: "pixelsUnit", _value: Math.round(clampT + inset) },
                    left: { _unit: "pixelsUnit", _value: Math.round(clampL + inset) },
                    bottom: { _unit: "pixelsUnit", _value: Math.round(clampB - inset) },
                    right: { _unit: "pixelsUnit", _value: Math.round(clampR - inset) }
                  },
                  antialias: true
                }
              ],
              { dialogOptions: "dontDisplay" }
            );

            await action.batchPlay(
              [
                {
                  _obj: "feather",
                  radius: { _unit: "pixelsUnit", _value: featherRadius }
                }
              ],
              { dialogOptions: "dontDisplay" }
            );

            await revealSelectionAsLayerMask(entry.targetId);
            await deselectSelectionSafe();

            for (let c = 0; c < clippedAboveIds.length; c++) {
              await setClippingMask(clippedAboveIds[c], true);
            }
            try {
              await selectLayerById(entry.origId || entry.targetId);
            } catch (_) {}

            maskedCount++;
          }
        } finally {
          if (hostControl && maskSuspension) {
            try {
              await hostControl.resumeHistory(maskSuspension, true);
            } catch (_) {}
            maskSuspension = null;
          }
        }
      },
      { commandName: modeLabel }
    );

    setStatus(
      maskedCount > 0
        ? `${maskedCount} frame/layer par ${modeLabel} lag gaya!`
        : "Layer par mask nahi lag paya.",
      maskedCount === 0
    );
  } catch (err) {
    setStatus(`${modeLabel} error: ${err.message}`, true);
  }
}

async function applyCustomBrushMaskFile(entry, isOpaqueFile, label) {
  if (!entry) return;
  const token = fs.createSessionToken(entry);
  return applySoftEdgeMaskUnified("custom", { token, isOpaqueFile: !!isOpaqueFile, label });
}

async function applyBuiltInBrushMask(maskFileName, label) {
  try {
    const pluginFolder = await fs.getPluginFolder();
    const masksDir = await pluginFolder.getEntry("masks");
    const maskEntry = await masksDir.getEntry(maskFileName);
    return applyCustomBrushMaskFile(maskEntry, false, label || maskFileName);
  } catch (err) {
    setStatus(`Mask load error: ${err.message}`, true);
  }
}

async function pickAndApplyCustomMaskFile() {
  try {
    const entry = await fs.getFileForOpening({
      types: ["png", "jpg", "jpeg", "tif", "tiff", "psd", "webp"]
    });
    if (!entry) return;
    const isOpaque = /\.(jpe?g|bmp)$/i.test(entry.name || "");
    return applyCustomBrushMaskFile(entry, isOpaque, entry.name || "Custom");
  } catch (err) {
    setStatus(`Custom mask file error: ${err.message}`, true);
  }
}

/* =========================================================
 * 3. AUTO SHEET MAKER ENGINE (MULTI-FOLDER + HALF/FULL SPREAD + RANDOM NON-REPEAT)
 * ========================================================= */
let templateFolderSources = []; // { id, name, token, entry, items, isFullSpread }
let templateEntries = [];       // { entry, name, folderId, vCount, hCount, total, isFullSpreadTpl, isExactNamed }
let halfTemplates = [];
let fullSpreadTemplates = [];
let usedTemplateNames = new Set();

function loadUsedTemplatesFromStorage() {
  try {
    const raw = localStorage.getItem(ASM_USED_TPLS_KEY);
    if (raw) {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) usedTemplateNames = new Set(arr);
    }
  } catch (_) {}
}

function saveUsedTemplatesToStorage() {
  try {
    const arr = Array.from(usedTemplateNames);
    if (arr.length > 500) {
      arr.splice(0, arr.length - 500);
      usedTemplateNames = new Set(arr);
    }
    localStorage.setItem(ASM_USED_TPLS_KEY, JSON.stringify(arr));
  } catch (_) {}
}

function saveTemplateFolderTokensToStorage() {
  try {
    const list = [];
    for (let i = 0; i < templateFolderSources.length; i++) {
      const s = templateFolderSources[i];
      if (s && s.token) {
        list.push({ token: s.token, name: s.name });
      }
    }
    localStorage.setItem(ASM_TPL_TOKENS_LIST_KEY, JSON.stringify(list));
  } catch (_) {}
}

function rebuildTemplateIndex() {
  const all = [];
  const half = [];
  const full = [];
  for (let i = 0; i < templateFolderSources.length; i++) {
    const src = templateFolderSources[i];
    if (!src || !src.items) continue;
    for (let j = 0; j < src.items.length; j++) {
      const item = src.items[j];
      all.push(item);
      if (item.isFullSpreadTpl) full.push(item);
      else half.push(item);
    }
  }
  templateEntries = all;
  halfTemplates = half;
  fullSpreadTemplates = full;
  updateTemplateFolderUI();
}

function removeTemplateFolderSource(folderId) {
  templateFolderSources = templateFolderSources.filter((s) => s.id !== folderId);
  saveTemplateFolderTokensToStorage();
  rebuildTemplateIndex();
  setStatus("Layout folder remove ho gaya.");
}

function renderTemplateFoldersListUI() {
  const box = document.getElementById("tplFoldersList");
  if (!box) return;
  if (templateFolderSources.length === 0) {
    box.style.display = "none";
    box.innerHTML = "";
    return;
  }
  box.style.display = "block";
  box.innerHTML = "";
  for (let i = 0; i < templateFolderSources.length; i++) {
    const src = templateFolderSources[i];
    const row = document.createElement("div");
    row.className = "tpl-folder-item";

    const lbl = document.createElement("span");
    lbl.style.flex = "1";
    lbl.style.overflow = "hidden";
    lbl.style.whiteSpace = "nowrap";
    const kindTag = src.isFullSpread ? "Full/12x36" : "Half/18x12";
    lbl.textContent = `📁 ${src.name} (${src.items.length} PSD • ${kindTag})`;
    lbl.title = src.id;

    const del = document.createElement("span");
    del.className = "ft-del-btn";
    del.textContent = "✕";
    del.title = "Layout folder hatayein";
    del.addEventListener("click", (ev) => {
      ev.stopPropagation();
      removeTemplateFolderSource(src.id);
    });

    row.appendChild(lbl);
    row.appendChild(del);
    box.appendChild(row);
  }
}

function updateTemplateFolderUI() {
  const lbl = document.getElementById("lblTemplateFolder");
  if (lbl) {
    if (templateEntries.length > 0) {
      const unused = Math.max(0, templateEntries.length - usedTemplateNames.size);
      lbl.textContent = `Layouts: ${templateFolderSources.length} folder • ${templateEntries.length} PSD (${unused} fresh)`;
      lbl.title = templateFolderSources.map((s) => s.name).join(" + ");
    } else {
      lbl.textContent = "Layouts: Folder chunein (18×12 ya 12×36)";
      lbl.title = "Use Folder to choose a layout folder on this computer.";
    }
  }
  renderTemplateFoldersListUI();
}

function getTargetSheetConfig() {
  const wEl = document.getElementById("inpSheetW");
  const hEl = document.getElementById("inpSheetH");
  const dEl = document.getElementById("inpSheetDpi");
  const wIn = parseFloat(wEl ? wEl.value : "36") || 36;
  const hIn = parseFloat(hEl ? hEl.value : "12") || 12;
  const dpi = Math.max(72, parseInt(dEl ? dEl.value : "200", 10) || 200);
  const ratio = Math.max(wIn, hIn) / Math.max(0.1, Math.min(wIn, hIn));
  const isSpread = ratio >= 2.1;
  return { wIn, hIn, dpi, isSpread };
}

function updateSheetModeUI() {
  const cfg = getTargetSheetConfig();
  const badge = document.getElementById("lblSheetModeHint");
  if (badge) {
    badge.textContent = cfg.isSpread
      ? "2-Page Spread / Full 12×36"
      : "Single-Page (1 PSD File)";
  }
  const goBtn = document.getElementById("btnMakeAutoSheet");
  if (goBtn) {
    const n = selectedGalleryItems.length;
    if (n > 0) {
      let vc = 0;
      let hc = 0;
      for (let i = 0; i < n; i++) {
        if (selectedGalleryItems[i].isPortrait) vc++;
        else hc++;
      }
      goBtn.textContent = `⚡ Make 1 Sheet (${n}: ${vc}V+${hc}H)`;
    } else {
      goBtn.textContent = "⚡ Make 1 Sheet (Sel)";
    }
  }
}

async function detectPsdAspectFromSample(psdEntry) {
  try {
    const buf = await psdEntry.read({ format: uxp.storage.formats.binary });
    const bytes = new Uint8Array(buf);
    if (bytes.length >= 24 && bytes[0] === 0x38 && bytes[1] === 0x42 && bytes[2] === 0x50 && bytes[3] === 0x53) {
      const h = ((bytes[14] << 24) | (bytes[15] << 16) | (bytes[16] << 8) | bytes[17]) >>> 0;
      const w = ((bytes[18] << 24) | (bytes[19] << 16) | (bytes[20] << 8) | bytes[21]) >>> 0;
      if (w > 0 && h > 0) {
        return { width: w, height: h, aspect: w / h };
      }
    }
  } catch (_) {}
  return null;
}

async function scanSingleTemplateFolder(folder) {
  if (!folder) return { items: [], isFullSpread: false };
  setStatus(`Layouts scan ho rahe hain "${folder.name}"...`);

  const items = [];
  let folderSpreadDetected = /12\s*[x×]\s*36|15\s*[x×]\s*40|spread|full/i.test(folder.name || "");

  async function walkDir(dirEntry, depth, parentIsSpread) {
    const entries = await dirEntry.getEntries();
    const dirPsds = [];
    const subDirs = [];

    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (e.isFile) {
        if (e.name.toLowerCase().endsWith(".psd")) dirPsds.push(e);
      } else if (e.isFolder && depth < 2) {
        const low = e.name.toLowerCase();
        if (low !== "thumbnails" && low !== "_ac_thumbs" && !low.startsWith(".")) {
          subDirs.push(e);
        }
      }
    }

    let dirIsSpread = parentIsSpread || /12\s*[x×]\s*36|15\s*[x×]\s*40|spread|full/i.test(dirEntry.name || "");
    if (!dirIsSpread && dirPsds.length > 0) {
      const sample = await detectPsdAspectFromSample(dirPsds[0]);
      if (sample && sample.aspect >= 2.1) {
        dirIsSpread = true;
        folderSpreadDetected = true;
      }
    }

    for (let i = 0; i < dirPsds.length; i++) {
      const e = dirPsds[i];
      const m = e.name.match(/^(\d+)V(\d+)H/i);
      const fileSpreadHint = /12\s*[x×]\s*36|15\s*[x×]\s*40|spread|full/i.test(e.name);
      const isFullSpreadTpl = dirIsSpread || fileSpreadHint;
      if (isFullSpreadTpl) folderSpreadDetected = true;

      if (m) {
        const vCount = parseInt(m[1], 10);
        const hCount = parseInt(m[2], 10);
        const total = vCount + hCount;
        if (total <= 0) continue;
        items.push({
          entry: e,
          name: e.name,
          folderId: folder.nativePath,
          vCount,
          hCount,
          total,
          isFullSpreadTpl,
          isExactNamed: true
        });
      } else {
        items.push({
          entry: e,
          name: e.name,
          folderId: folder.nativePath,
          vCount: -1,
          hCount: -1,
          total: -1,
          isFullSpreadTpl,
          isExactNamed: false
        });
      }
    }

    for (let k = 0; k < subDirs.length; k++) {
      await walkDir(subDirs[k], depth + 1, dirIsSpread);
    }
  }

  await walkDir(folder, 0, folderSpreadDetected);
  return { items, isFullSpread: folderSpreadDetected };
}

async function addTemplateFolderEntry(folder, appendMode = false, existingToken = null) {
  if (!folder) return 0;
  const id = folder.nativePath || folder.name;
  if (appendMode && templateFolderSources.some((s) => s.id === id)) {
    setStatus(`"${folder.name}" folder pehle se add hai!`);
    return 0;
  }

  const scan = await scanSingleTemplateFolder(folder);
  let tok = existingToken;
  if (!tok) {
    try {
      tok = await fs.createPersistentToken(folder);
    } catch (_) {
      tok = null;
    }
  }

  const sourceRec = {
    id,
    name: folder.name || "Layouts",
    token: tok,
    entry: folder,
    items: scan.items,
    isFullSpread: scan.isFullSpread
  };

  if (!appendMode) {
    templateFolderSources = [sourceRec];
  } else {
    templateFolderSources.push(sourceRec);
  }
  saveTemplateFolderTokensToStorage();
  rebuildTemplateIndex();
  return scan.items.length;
}

async function restoreOrLoadDefaultTemplateFolder() {
  loadUsedTemplatesFromStorage();
  let restoredAny = false;

  // 1. Try saved multi-folder tokens list
  try {
    const rawList = localStorage.getItem(ASM_TPL_TOKENS_LIST_KEY);
    if (rawList) {
      const parsed = JSON.parse(rawList);
      if (Array.isArray(parsed) && parsed.length > 0) {
        for (let i = 0; i < parsed.length; i++) {
          const item = parsed[i];
          if (!item || !item.token) continue;
          try {
            const entry = await fs.getEntryForPersistentToken(item.token);
            if (entry && entry.isFolder) {
              await addTemplateFolderEntry(entry, restoredAny, item.token);
              restoredAny = true;
            }
          } catch (_) {}
        }
      }
    }
  } catch (_) {}

  // 2. Legacy single-folder token fallback
  if (!restoredAny) {
    try {
      const token = localStorage.getItem(ASM_TPL_TOKEN_KEY);
      if (token) {
        const entry = await fs.getEntryForPersistentToken(token);
        if (entry && entry.isFolder) {
          await addTemplateFolderEntry(entry, false, token);
          restoredAny = true;
        }
      }
    } catch (_) {}
  }

  // Do not assume a machine-specific path: UXP folder access must be granted
  // by the user with the folder picker and can then be restored by token.
  updateTemplateFolderUI();
  if (templateEntries.length > 0) {
    setStatus(`Layouts ready: ${templateFolderSources.length} folder (${templateEntries.length} PSDs)!`);
  } else {
    setStatus("Layout folder chunein — aapke selection ko agali baar ke liye yaad rakhenge.");
  }
  return restoredAny ? templateFolderSources[0].entry : null;
}

async function pickTemplateFolder(appendMode = false) {
  try {
    const folder = await fs.getFolder();
    if (!folder) return null;
    const cnt = await addTemplateFolderEntry(folder, appendMode, null);
    if (cnt === 0 && templateEntries.length === 0) {
      setStatus(`"${folder.name}" mein koi .psd layout nahi mila.`, true);
    } else {
      setStatus(
        appendMode
          ? `+"${folder.name}" (${cnt} PSD) add hua! Total: ${templateEntries.length} PSD`
          : `Layout folder set: "${folder.name}" (${cnt} PSDs ready)!`
      );
    }
    return folder;
  } catch (err) {
    setStatus(`Layout folder error: ${err.message}`, true);
    return null;
  }
}

function buildLookupMaps(list) {
  const byVH = new Map();
  const byTotal = new Map();
  const anyNamed = [];
  for (let i = 0; i < list.length; i++) {
    const t = list[i];
    if (t.isExactNamed && t.total > 0) {
      const k = `${t.vCount},${t.hCount}`;
      if (!byVH.has(k)) byVH.set(k, []);
      byVH.get(k).push(t);
      if (!byTotal.has(t.total)) byTotal.set(t.total, []);
      byTotal.get(t.total).push(t);
    } else {
      anyNamed.push(t);
    }
  }
  return { byVH, byTotal, anyNamed };
}

function pickRandomFromPool(pool, excludeSet = null) {
  if (!pool || pool.length === 0) return null;
  const fresh = pool.filter((t) => !usedTemplateNames.has(t.name) && !(excludeSet && excludeSet.has(t.name)));
  const candidates = fresh.length > 0
    ? fresh
    : pool.filter((t) => !(excludeSet && excludeSet.has(t.name)));
  const finalList = candidates.length > 0 ? candidates : pool;
  const idx = Math.floor(Math.random() * finalList.length);
  return { tpl: finalList[idx], freshCount: fresh.length };
}

function findBestFromMaps(maps, vNeed, hNeed, excludeSet = null) {
  const exactPool = maps.byVH.get(`${vNeed},${hNeed}`);
  if (exactPool && exactPool.length > 0) {
    return pickRandomFromPool(exactPool, excludeSet);
  }
  const totalNeed = vNeed + hNeed;
  const totPool = maps.byTotal.get(totalNeed);
  if (totPool && totPool.length > 0) {
    let bestDiff = 999;
    for (let i = 0; i < totPool.length; i++) {
      const d = Math.abs(totPool[i].vCount - vNeed);
      if (d < bestDiff) bestDiff = d;
    }
    const closest = totPool.filter((t) => Math.abs(t.vCount - vNeed) <= bestDiff + 1);
    return pickRandomFromPool(closest, excludeSet);
  }
  if (maps.anyNamed && maps.anyNamed.length > 0) {
    return pickRandomFromPool(maps.anyNamed, excludeSet);
  }
  let nearestPool = null;
  let nearestDist = 999;
  for (const [tot, arr] of maps.byTotal.entries()) {
    const dist = Math.abs(tot - totalNeed) + (tot < totalNeed ? 0.5 : 0);
    if (dist < nearestDist && arr.length > 0) {
      nearestDist = dist;
      nearestPool = arr;
    }
  }
  return pickRandomFromPool(nearestPool, excludeSet);
}

function pickAutoTemplatesForPhotos(vPhotos, hPhotos, isSpread) {
  const V = vPhotos.length;
  const H = hPhotos.length;
  const total = V + H;

  const halfList = halfTemplates.length > 0 ? halfTemplates : templateEntries;
  const fullList = fullSpreadTemplates;
  const halfMaps = buildLookupMaps(halfList);
  const fullMaps = buildLookupMaps(fullList);

  if (!isSpread) {
    const res = findBestFromMaps(halfMaps, V, H) || findBestFromMaps(fullMaps, V, H);
    if (!res || !res.tpl) throw new Error("Matching PSD template nahi mila.");
    return {
      mode: "single",
      single: { tpl: res.tpl, vPhotos: vPhotos.slice(), hPhotos: hPhotos.slice() }
    };
  }

  // Spread mode (12x36 / 15x40): Check if native Full-Spread PSDs are available!
  let canUseFullSpread = false;
  let fullCandidate = null;
  if (fullList.length > 0) {
    const exactFull = fullMaps.byVH.get(`${V},${H}`) || fullMaps.byTotal.get(total) || (fullMaps.anyNamed.length > 0 ? fullMaps.anyNamed : null);
    if (exactFull && exactFull.length > 0) {
      fullCandidate = pickRandomFromPool(exactFull);
    } else {
      fullCandidate = findBestFromMaps(fullMaps, V, H);
    }
    canUseFullSpread = !!(fullCandidate && fullCandidate.tpl);
  }

  const hasHalfPool = halfTemplates.length > 0;
  // If only Full-Spread PSDs exist, OR randomly choose Full-Spread 50% when both Half & Full folders exist
  if (canUseFullSpread && (!hasHalfPool || Math.random() < 0.5)) {
    return {
      mode: "singleFull",
      single: { tpl: fullCandidate.tpl, vPhotos: vPhotos.slice(), hPhotos: hPhotos.slice() }
    };
  }

  // 2-Half Spread mode (18x12 Left + 18x12 Right)
  const splits = [];
  for (let vL = 0; vL <= V; vL++) {
    for (let hL = 0; hL <= H; hL++) {
      const cntL = vL + hL;
      const vR = V - vL;
      const hR = H - hL;
      const cntR = vR + hR;
      if (cntL < 1 || cntR < 1) continue;

      const poolL = halfMaps.byVH.get(`${vL},${hL}`);
      const poolR = halfMaps.byVH.get(`${vR},${hR}`);
      if (!poolL || poolL.length === 0 || !poolR || poolR.length === 0) continue;

      const freshL = poolL.filter((t) => !usedTemplateNames.has(t.name)).length;
      const freshR = poolR.filter((t) => !usedTemplateNames.has(t.name)).length;
      if (freshL === 1 && freshR === 1 && poolL[0].name === poolR[0].name) continue;

      const balancePenalty = Math.abs(cntL - cntR);
      const freshBonus = (freshL > 0 ? 100 : 0) + (freshR > 0 ? 100 : 0) + Math.min(20, freshL) + Math.min(20, freshR);
      const score = freshBonus - balancePenalty * 6;
      splits.push({ vL, hL, vR, hR, poolL, poolR, score });
    }
  }

  let chosenSplit = null;
  if (splits.length > 0) {
    splits.sort((a, b) => b.score - a.score);
    const topScore = splits[0].score;
    const topCandidates = splits.filter((s) => s.score >= topScore - 18);
    chosenSplit = topCandidates[Math.floor(Math.random() * topCandidates.length)];
  }

  let leftPick, rightPick, vL, hL;
  if (chosenSplit) {
    vL = chosenSplit.vL;
    hL = chosenSplit.hL;
    leftPick = pickRandomFromPool(chosenSplit.poolL);
    const excl = new Set([leftPick.tpl.name]);
    rightPick = pickRandomFromPool(chosenSplit.poolR, excl);
  } else {
    const halfCount = Math.ceil(total / 2);
    vL = Math.min(V, halfCount);
    hL = Math.max(0, halfCount - vL);
    const vR = V - vL;
    const hR = H - hL;
    leftPick = findBestFromMaps(halfMaps, vL, hL);
    const excl = new Set(leftPick && leftPick.tpl ? [leftPick.tpl.name] : []);
    rightPick = findBestFromMaps(halfMaps, vR, hR, excl);
  }

  if (!leftPick || !leftPick.tpl || !rightPick || !rightPick.tpl) {
    if (canUseFullSpread) {
      return {
        mode: "singleFull",
        single: { tpl: fullCandidate.tpl, vPhotos: vPhotos.slice(), hPhotos: hPhotos.slice() }
      };
    }
    throw new Error("Is photo count ke liye suitable layout templates nahi mile.");
  }

  return {
    mode: "spread",
    left: {
      tpl: leftPick.tpl,
      vPhotos: vPhotos.slice(0, vL),
      hPhotos: hPhotos.slice(0, hL)
    },
    right: {
      tpl: rightPick.tpl,
      vPhotos: vPhotos.slice(vL),
      hPhotos: hPhotos.slice(hL)
    }
  };
}

function collectTemplateFrameLayers(layers, accV, accH, accOther) {
  if (!layers) return;
  for (let i = 0; i < layers.length; i++) {
    const l = layers[i];
    if (!l) continue;
    const name = String(l.name || "");
    if (/^ToolkitVFrame/i.test(name)) {
      accV.push(l);
    } else if (/^ToolkitHFrame/i.test(name)) {
      accH.push(l);
    } else if (l.layers && l.layers.length > 0) {
      collectTemplateFrameLayers(l.layers, accV, accH, accOther);
    }
  }
}

async function collectFallbackFramesForGenericPsd(layers, docW, docH, accV, accH) {
  if (!layers) return;
  for (let i = 0; i < layers.length; i++) {
    const l = layers[i];
    if (!l || l.isBackgroundLayer || l.visible === false) continue;
    if (l.layers && l.layers.length > 0) {
      await collectFallbackFramesForGenericPsd(l.layers, docW, docH, accV, accH);
      continue;
    }
    if (await isLayerClipped(l.id)) continue;

    // Check if layer above is clipped to this base layer OR if it's a frame-like box
    const b = getBoundsPx(l);
    const wRatio = b.width / Math.max(1, docW);
    const hRatio = b.height / Math.max(1, docH);
    const hasClippedAbove = i > 0 && (await isLayerClipped(layers[i - 1].id));
    const isFrameSized = wRatio >= 0.09 && hRatio >= 0.12 && !(wRatio >= 0.94 && hRatio >= 0.94);

    if (hasClippedAbove || (isFrameSized && /^(frame|box|photo|shape|rect|pic|layer)/i.test(String(l.name || "")))) {
      if (b.height > b.width) accV.push(l);
      else accH.push(l);
    }
  }
}

let selectedAsmBgMode = "random"; // "random" | "solid" | "split" | "gradient" | "none"

const SHEET_SOLID_PALETTE = [
  { name: "Warm Ivory",    r: 245, g: 238, b: 225 },
  { name: "Soft Blush",    r: 244, g: 223, b: 228 },
  { name: "Champagne",     r: 240, g: 229, b: 208 },
  { name: "Dusty Sage",    r: 217, g: 228, b: 218 },
  { name: "Sky Mist",      r: 218, g: 231, b: 242 },
  { name: "Peach Cream",   r: 247, g: 226, b: 212 },
  { name: "Lavender Soft", r: 229, g: 223, b: 238 },
  { name: "Warm Sand",     r: 232, g: 221, b: 202 },
  { name: "Powder Blue",   r: 212, g: 226, b: 236 },
  { name: "Olive Cream",   r: 228, g: 230, b: 214 },
  { name: "Deep Teal",     r: 28,  g: 56,  b: 60  },
  { name: "Royal Maroon",  r: 72,  g: 28,  b: 38  },
  { name: "Charcoal",      r: 42,  g: 46,  b: 54  },
  { name: "Espresso",      r: 58,  g: 42,  b: 35  }
];

const SHEET_SPLIT_PAIRS = [
  [{ r: 245, g: 238, b: 225 }, { r: 238, g: 216, b: 222 }],
  [{ r: 217, g: 228, b: 218 }, { r: 242, g: 232, b: 214 }],
  [{ r: 218, g: 231, b: 242 }, { r: 245, g: 237, b: 226 }],
  [{ r: 247, g: 226, b: 212 }, { r: 230, g: 224, b: 238 }],
  [{ r: 32,  g: 58,  b: 64  }, { r: 242, g: 232, b: 214 }],
  [{ r: 74,  g: 30,  b: 40  }, { r: 245, g: 238, b: 225 }],
  [{ r: 44,  g: 50,  b: 62  }, { r: 220, g: 232, b: 240 }],
  [{ r: 232, g: 221, b: 202 }, { r: 214, g: 226, b: 220 }],
  [{ r: 58,  g: 42,  b: 35  }, { r: 246, g: 228, b: 216 }],
  [{ r: 242, g: 221, b: 227 }, { r: 214, g: 226, b: 236 }]
];

const SHEET_GRADIENT_PAIRS = [
  [{ r: 247, g: 236, b: 218 }, { r: 238, g: 208, b: 216 }],
  [{ r: 212, g: 234, b: 232 }, { r: 245, g: 239, b: 227 }],
  [{ r: 248, g: 224, b: 206 }, { r: 225, g: 216, b: 238 }],
  [{ r: 208, g: 224, b: 240 }, { r: 236, g: 240, b: 244 }],
  [{ r: 30,  g: 62,  b: 68  }, { r: 16,  g: 32,  b: 42  }],
  [{ r: 86,  g: 32,  b: 46  }, { r: 46,  g: 22,  b: 32  }],
  [{ r: 44,  g: 54,  b: 72  }, { r: 22,  g: 28,  b: 40  }],
  [{ r: 238, g: 223, b: 196 }, { r: 216, g: 228, b: 216 }],
  [{ r: 242, g: 214, b: 222 }, { r: 214, g: 226, b: 242 }],
  [{ r: 66,  g: 46,  b: 38  }, { r: 34,  g: 24,  b: 22  }]
];

async function lockLayerById(layerId) {
  if (!layerId) return;
  try {
    await selectLayerById(layerId);
    const active = app.activeDocument.activeLayers[0];
    if (active) {
      try {
        active.locked = true;
      } catch (_) {}
    }
    await action.batchPlay(
      [
        {
          _obj: "applyLocking",
          _target: [{ _ref: "layer", _enum: "ordinal", _value: "targetEnum" }],
          layerLocking: {
            _obj: "layerLocking",
            protectAll: true
          }
        }
      ],
      { dialogOptions: "dontDisplay" }
    );
  } catch (_) {}
}

async function removeColorOverlayFromLayer(layerId) {
  if (!layerId) return;
  try {
    await selectLayerById(layerId);
    const res = await action.batchPlay(
      [
        {
          _obj: "get",
          _target: [
            { _ref: "property", _property: "layerEffects" },
            { _ref: "layer", _enum: "ordinal", _value: "targetEnum" }
          ]
        }
      ],
      {}
    );
    const fx = res && res[0] && res[0].layerEffects ? res[0].layerEffects : null;
    if (!fx || !fx.solidFill) return;

    const updatedFx = Object.assign({}, fx);
    delete updatedFx.solidFill;

    const remainingKeys = Object.keys(updatedFx).filter((k) => k !== "_obj" && k !== "scale" && k !== "masterFXSwitch");
    if (remainingKeys.length === 0) {
      await action.batchPlay(
        [
          {
            _obj: "clearAll",
            _target: [
              { _ref: "property", _property: "layerEffects" },
              { _ref: "layer", _enum: "ordinal", _value: "targetEnum" }
            ]
          }
        ],
        { dialogOptions: "dontDisplay" }
      );
    } else {
      await action.batchPlay(
        [
          {
            _obj: "set",
            _target: [
              { _ref: "property", _property: "layerEffects" },
              { _ref: "layer", _enum: "ordinal", _value: "targetEnum" }
            ],
            to: updatedFx
          }
        ],
        { dialogOptions: "dontDisplay" }
      );
    }
  } catch (_) {}
}

async function makeSolidFillLayer(name, rgb) {
  await action.batchPlay(
    [
      {
        _obj: "make",
        _target: [{ _ref: "contentLayer" }],
        using: {
          _obj: "contentLayer",
          name,
          type: {
            _obj: "solidColorLayer",
            color: {
              _obj: "RGBColor",
              red: rgb.r,
              grain: rgb.g,
              blue: rgb.b
            }
          }
        },
        _options: { dialogOptions: "dontDisplay" }
      }
    ],
    {}
  );
  const created = app.activeDocument.activeLayers[0];
  return created ? created.id : null;
}

async function applySheetBackgroundDesign(targetDoc, bgMode, fullW, fullH, isSpread) {
  let mode = bgMode || "random";
  if (mode === "random") {
    const choices = isSpread ? ["solid", "split", "gradient"] : ["solid", "gradient"];
    mode = choices[Math.floor(Math.random() * choices.length)];
  }
  if (mode === "none") return "White";

  app.activeDocument = targetDoc;
  const bottomLayers = targetDoc.layers || [];
  if (bottomLayers.length > 0) {
    try {
      await selectLayerById(bottomLayers[bottomLayers.length - 1].id);
    } catch (_) {}
  }

  if (mode === "solid") {
    const c = SHEET_SOLID_PALETTE[Math.floor(Math.random() * SHEET_SOLID_PALETTE.length)];
    const bgId = await makeSolidFillLayer(`Sheet_BG_${c.name.replace(/\s+/g, "_")}`, c);
    await lockLayerById(bgId);
    return `Solid (${c.name})`;
  }

  if (mode === "split") {
    const pair = SHEET_SPLIT_PAIRS[Math.floor(Math.random() * SHEET_SPLIT_PAIRS.length)];
    const flip = Math.random() < 0.5;
    const colL = flip ? pair[1] : pair[0];
    const colR = flip ? pair[0] : pair[1];
    const halfW = Math.round(fullW / 2);

    await action.batchPlay(
      [
        {
          _obj: "set",
          _target: [{ _ref: "channel", _property: "selection" }],
          to: {
            _obj: "rectangle",
            top: { _unit: "pixelsUnit", _value: 0 },
            left: { _unit: "pixelsUnit", _value: 0 },
            bottom: { _unit: "pixelsUnit", _value: fullH },
            right: { _unit: "pixelsUnit", _value: halfW }
          }
        }
      ],
      { dialogOptions: "dontDisplay" }
    );
    const leftBgId = await makeSolidFillLayer("Sheet_BG_Left", colL);
    await deselectSelectionSafe();

    await action.batchPlay(
      [
        {
          _obj: "set",
          _target: [{ _ref: "channel", _property: "selection" }],
          to: {
            _obj: "rectangle",
            top: { _unit: "pixelsUnit", _value: 0 },
            left: { _unit: "pixelsUnit", _value: halfW },
            bottom: { _unit: "pixelsUnit", _value: fullH },
            right: { _unit: "pixelsUnit", _value: fullW }
          }
        }
      ],
      { dialogOptions: "dontDisplay" }
    );
    const rightBgId = await makeSolidFillLayer("Sheet_BG_Right", colR);
    await deselectSelectionSafe();

    await lockLayerById(leftBgId);
    await lockLayerById(rightBgId);
    return "L/R Split Color";
  }

  const gPair = SHEET_GRADIENT_PAIRS[Math.floor(Math.random() * SHEET_GRADIENT_PAIRS.length)];
  const flipG = Math.random() < 0.5;
  const c1 = flipG ? gPair[1] : gPair[0];
  const c2 = flipG ? gPair[0] : gPair[1];
  const angles = [0, 20, -20, 90, 135];
  const angleVal = angles[Math.floor(Math.random() * angles.length)];

  await action.batchPlay(
    [
      {
        _obj: "make",
        _target: [{ _ref: "contentLayer" }],
        using: {
          _obj: "contentLayer",
          name: "Sheet_BG_Gradient",
          type: {
            _obj: "gradientLayer",
            angle: { _unit: "angleUnit", _value: angleVal },
            type: { _enum: "gradientType", _value: "linear" },
            gradient: {
              _obj: "gradientColor",
              name: "Album Studio Gradient",
              gradientKind: { _enum: "gradientKind", _value: "smooth" },
              colors: [
                {
                  _obj: "colorStop",
                  color: { _obj: "RGBColor", red: c1.r, grain: c1.g, blue: c1.b },
                  type: { _enum: "colorStopType", _value: "userStop" },
                  location: 0,
                  midpoint: 50
                },
                {
                  _obj: "colorStop",
                  color: { _obj: "RGBColor", red: c2.r, grain: c2.g, blue: c2.b },
                  type: { _enum: "colorStopType", _value: "userStop" },
                  location: 4096,
                  midpoint: 50
                }
              ],
              transparency: [
                {
                  _obj: "transferSpec",
                  opacity: { _unit: "percentUnit", _value: 100 },
                  location: 0,
                  midpoint: 50
                },
                {
                  _obj: "transferSpec",
                  opacity: { _unit: "percentUnit", _value: 100 },
                  location: 4096,
                  midpoint: 50
                }
              ]
            }
          }
        },
        _options: { dialogOptions: "dontDisplay" }
      }
    ],
    {}
  );
  const gradLayer = app.activeDocument.activeLayers[0];
  if (gradLayer) await lockLayerById(gradLayer.id);
  return "Gradient Color";
}

async function removeBackgroundLayerIfPresent(doc) {
  const layers = doc.layers || [];
  for (let i = 0; i < layers.length; i++) {
    if (layers[i] && layers[i].isBackgroundLayer) {
      try {
        await selectLayerById(layers[i].id);
        await action.batchPlay(
          [
            {
              _obj: "set",
              _target: [{ _ref: "layer", _property: "background" }],
              to: { _obj: "layer", name: "Template_BG_Remove" }
            }
          ],
          { dialogOptions: "dontDisplay" }
        );
        const unlocked = app.activeDocument.activeLayers[0];
        if (unlocked && unlocked.name === "Template_BG_Remove") {
          await unlocked.delete();
        }
      } catch (_) {}
      break;
    }
  }
}

async function safeCloseDocWithoutSaving(doc) {
  if (!doc) return;
  try {
    await action.batchPlay(
      [
        {
          _obj: "close",
          _target: [{ _ref: "document", _id: doc.id }],
          saving: { _enum: "saveOptions", _value: "no" },
          _options: { dialogOptions: "dontDisplay" }
        }
      ],
      {}
    );
  } catch (_) {
    try {
      await doc.closeWithoutSaving();
    } catch (__) {}
  }
}

async function populateTemplateHalfIntoSheet(halfPlan, targetDoc, destX, destY, destW, destH, dpi, groupName, clipToHalf) {
  const tmpDoc = await app.open(halfPlan.tpl.entry);
  if (!tmpDoc) throw new Error(`Template "${halfPlan.tpl.name}" khul nahi paya.`);

  let destGroup = null;
  let dupedLooseIds = [];
  let srcBounds = { left: 0, top: 0 };

  try {
    app.activeDocument = tmpDoc;
    try {
      await action.batchPlay(
        [{ _obj: "convertMode", to: { _class: "RGBColorMode" }, merge: false }],
        { dialogOptions: "dontDisplay" }
      );
    } catch (_) {}

    await tmpDoc.resizeImage(destW, destH, dpi);
    // Remove solid white template background so Sheet Color / Split / Gradient shows cleanly
    await removeBackgroundLayerIfPresent(tmpDoc);

    const vFrames = [];
    const hFrames = [];
    collectTemplateFrameLayers(tmpDoc.layers, vFrames, hFrames, []);
    if (vFrames.length + hFrames.length === 0) {
      await collectFallbackFramesForGenericPsd(tmpDoc.layers, destW, destH, vFrames, hFrames);
    }
    vFrames.sort((a, b) => String(a.name).localeCompare(String(b.name)));
    hFrames.sort((a, b) => String(a.name).localeCompare(String(b.name)));

    // Strip any Color Overlay (solidFill) style from template frames cleanly
    const allTemplateFrames = vFrames.concat(hFrames);
    for (let f = 0; f < allTemplateFrames.length; f++) {
      await removeColorOverlayFromLayer(allTemplateFrames[f].id);
    }

    const unusedVFrames = vFrames.slice();
    const unusedHFrames = hFrames.slice();
    const assignments = [];

    for (let i = 0; i < halfPlan.vPhotos.length; i++) {
      if (unusedVFrames.length > 0) {
        assignments.push({ photo: halfPlan.vPhotos[i], frame: unusedVFrames.shift() });
      } else if (unusedHFrames.length > 0) {
        assignments.push({ photo: halfPlan.vPhotos[i], frame: unusedHFrames.shift() });
      }
    }
    for (let i = 0; i < halfPlan.hPhotos.length; i++) {
      if (unusedHFrames.length > 0) {
        assignments.push({ photo: halfPlan.hPhotos[i], frame: unusedHFrames.shift() });
      } else if (unusedVFrames.length > 0) {
        assignments.push({ photo: halfPlan.hPhotos[i], frame: unusedVFrames.shift() });
      }
    }

    for (let a = 0; a < assignments.length; a++) {
      const pair = assignments[a];
      await placeSinglePhotoIntoFrame(pair.photo.entry, pair.frame, pair.photo);
    }

    // Trim any overhang outside 0..destW before copying so Left never bleeds onto Right when ungrouped
    if (clipToHalf) {
      try {
        await tmpDoc.crop({ left: 0, top: 0, right: destW, bottom: destH });
      } catch (_) {}
    }

    // Group temporarily only to transport whole stack + position accurately, then Ungroup inside targetDoc
    const rootLayers = (tmpDoc.layers || []).slice();
    let tmpGroup = null;
    if (rootLayers.length > 0) {
      try {
        tmpGroup = await tmpDoc.createLayerGroup({ name: groupName, fromLayers: rootLayers });
      } catch (_) {
        tmpGroup = null;
      }
    }

    if (tmpGroup) {
      srcBounds = getBoundsPx(tmpGroup);
      destGroup = await tmpGroup.duplicate(targetDoc);
    } else {
      for (let r = rootLayers.length - 1; r >= 0; r--) {
        try {
          const d = await rootLayers[r].duplicate(targetDoc);
          if (d) dupedLooseIds.push(d);
        } catch (_) {}
      }
      if (dupedLooseIds.length > 0) {
        try {
          app.activeDocument = targetDoc;
          destGroup = await targetDoc.createLayerGroup({ name: groupName, fromLayers: dupedLooseIds });
        } catch (_) {
          destGroup = dupedLooseIds[0];
        }
      }
    }
  } finally {
    await safeCloseDocWithoutSaving(tmpDoc);
  }

  app.activeDocument = targetDoc;
  if (!destGroup) return;

  await selectLayerById(destGroup.id);
  const curB = getBoundsPx(destGroup);
  const dx = destX + srcBounds.left - curB.left;
  const dy = destY + srcBounds.top - curB.top;
  if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
    await destGroup.translate(dx, dy);
  }

  // Ungroup so ONLY the outer wrapper folder is removed while all inner layers & clipping masks stay intact!
  try {
    await selectLayerById(destGroup.id);
    await action.batchPlay(
      [
        {
          _obj: "ungroupLayersEvent",
          _target: [{ _ref: "layer", _enum: "ordinal", _value: "targetEnum" }]
        }
      ],
      { dialogOptions: "dontDisplay" }
    );
  } catch (_) {}
}

let autoAlbumRunning = false;
let autoAlbumAbortRequested = false;

function getBatchAlbumConfig() {
  const minEl = document.getElementById("inpMinPhotos");
  const maxEl = document.getElementById("inpMaxPhotos");
  const startEl = document.getElementById("inpStartNum");

  let minP = parseInt(minEl ? minEl.value : "4", 10);
  if (Number.isNaN(minP) || minP < 1) minP = 1;
  if (minP > 30) minP = 30;

  let maxP = parseInt(maxEl ? maxEl.value : "8", 10);
  if (Number.isNaN(maxP) || maxP < minP) maxP = minP;
  if (maxP > 30) maxP = 30;

  let startNum = parseInt(startEl ? startEl.value : "1", 10);
  if (Number.isNaN(startNum) || startNum < 0) startNum = 1;

  return { minP, maxP, startNum };
}

function planPhotoChunksForGroup(groupPhotos, minP, maxP) {
  const chunks = [];
  let idx = 0;
  const total = groupPhotos.length;

  while (idx < total) {
    const rem = total - idx;
    let take = rem;

    if (rem > maxP) {
      const maxValidK = Math.min(maxP, rem - minP);
      if (maxValidK >= minP) {
        take = minP + Math.floor(Math.random() * (maxValidK - minP + 1));
      } else {
        take = Math.min(maxP, Math.max(minP, Math.ceil(rem / 2)));
      }
    }

    chunks.push(groupPhotos.slice(idx, idx + take));
    idx += take;
  }
  return chunks;
}

function buildBatchSheetQueue(minP, maxP) {
  const jobs = [];
  const baseList = getFilteredGalleryEntries().filter((item) => !usedPhotoPaths.has(item.entry.nativePath));
  if (baseList.length === 0) return jobs;

  const groupedMap = new Map();
  const orderedKeys = [];
  for (let i = 0; i < baseList.length; i++) {
    const item = baseList[i];
    const key = item.nodeId || item.rootId || "__DEFAULT__";
    if (!groupedMap.has(key)) {
      groupedMap.set(key, {
        folderName: item.subName || item.rootName || "Album",
        photos: []
      });
      orderedKeys.push(key);
    }
    groupedMap.get(key).photos.push(item);
  }

  for (let k = 0; k < orderedKeys.length; k++) {
    const grp = groupedMap.get(orderedKeys[k]);
    const chunks = planPhotoChunksForGroup(grp.photos, minP, maxP);
    for (let c = 0; c < chunks.length; c++) {
      jobs.push({
        folderName: grp.folderName,
        photos: chunks[c]
      });
    }
  }
  return jobs;
}

async function runAutoSheetModalCore(photos, cfg, addGuides, modalTitle, saveOptions = null) {
  const vPhotos = photos.filter((p) => p.isPortrait);
  const hPhotos = photos.filter((p) => !p.isPortrait);

  if (usedTemplateNames.size >= templateEntries.length && templateEntries.length > 0) {
    usedTemplateNames.clear();
  }

  const effectiveSpread = cfg.isSpread && photos.length >= 2;
  const plan = pickAutoTemplatesForPhotos(vPhotos, hPhotos, effectiveSpread);

  const fullW = Math.round(cfg.wIn * cfg.dpi);
  const fullH = Math.round(cfg.hIn * cfg.dpi);
  const sheetName =
    saveOptions && saveOptions.fileName
      ? saveOptions.fileName.replace(/\.psd$/i, "")
      : `AutoSheet_${cfg.hIn}x${cfg.wIn}_${cfg.dpi}DPI`;

  let appliedBgLabel = "White";
  activeModalCommand = modalTitle || "Auto Sheet Maker";
  try {
    await core.executeAsModal(
      async (executionControl) => {
        await setRulerUnitsInches();
        safeReportProgress(executionControl, 0.08, "Creating new album sheet...");
        await action.batchPlay(buildNewDocDescriptor(sheetName, cfg.wIn, cfg.hIn, cfg.dpi, addGuides), {});
        const targetDoc = app.activeDocument;
        if (!targetDoc) throw new Error("Target sheet create nahi ho payi.");

        appliedBgLabel = await applySheetBackgroundDesign(targetDoc, selectedAsmBgMode, fullW, fullH, effectiveSpread);

        if (plan.mode === "single" || plan.mode === "singleFull") {
          setStatus(`Filling 1 PSD (${plan.single.tpl.name})...`);
          safeReportProgress(executionControl, 0.35, `Applying ${plan.single.tpl.name}...`);
          await populateTemplateHalfIntoSheet(
            plan.single,
            targetDoc,
            0,
            0,
            fullW,
            fullH,
            cfg.dpi,
            `Design (${plan.single.tpl.name.replace(/\.psd$/i, "")})`,
            false
          );
          usedTemplateNames.add(plan.single.tpl.name);
        } else {
          const halfW = Math.round(fullW / 2);
          setStatus(`Left Page: ${plan.left.tpl.name}...`);
          safeReportProgress(executionControl, 0.25, `Left: ${plan.left.tpl.name}`);
          await populateTemplateHalfIntoSheet(
            plan.left,
            targetDoc,
            0,
            0,
            halfW,
            fullH,
            cfg.dpi,
            `Left Page (${plan.left.tpl.name.replace(/\.psd$/i, "")})`,
            true
          );

          setStatus(`Right Page: ${plan.right.tpl.name}...`);
          safeReportProgress(executionControl, 0.65, `Right: ${plan.right.tpl.name}`);
          await populateTemplateHalfIntoSheet(
            plan.right,
            targetDoc,
            halfW,
            0,
            fullW - halfW,
            fullH,
            cfg.dpi,
            `Right Page (${plan.right.tpl.name.replace(/\.psd$/i, "")})`,
            true
          );

          usedTemplateNames.add(plan.left.tpl.name);
          usedTemplateNames.add(plan.right.tpl.name);
        }

        app.activeDocument = targetDoc;

        if (saveOptions && saveOptions.targetFolder && saveOptions.fileName) {
          safeReportProgress(executionControl, 0.9, `Saving ${saveOptions.fileName}...`);
          await saveDocAsPsdAndClose(targetDoc, saveOptions.targetFolder, saveOptions.fileName);
        }

        safeReportProgress(executionControl, 1.0, "Done");
      },
      { commandName: modalTitle || "Auto Sheet Maker" }
    );

    saveUsedTemplatesToStorage();
    for (let i = 0; i < photos.length; i++) {
      usedPhotoPaths.add(photos[i].entry.nativePath);
    }

    return { plan, appliedBgLabel };
  } finally {
    activeModalCommand = null;
  }
}

async function buildAutoSheetFromSelection() {
  if (autoAlbumRunning) {
    return setStatus("Auto Full Album chal raha hai — pehle complete ya Stop hone dein.", true);
  }
  if (activeModalCommand) {
    return setStatus(`Pehle "${activeModalCommand}" complete karein.`, true);
  }

  if (templateEntries.length === 0) {
    await restoreOrLoadDefaultTemplateFolder();
    if (templateEntries.length === 0) {
      await pickTemplateFolder();
      if (templateEntries.length === 0) {
        return setStatus("Pehle Template PSD folder chunein.", true);
      }
    }
  }

  const photos = selectedGalleryItems.slice();
  if (photos.length === 0) {
    return setStatus("Make 1 Sheet ke liye Photo Browser mein photos select karein (ya Auto Full Album dabayein).", true);
  }

  const cfg = getTargetSheetConfig();
  if (cfg.isSpread && photos.length < 2) {
    return setStatus("12×36 / 15×40 Spread ke liye kam se kam 2 photos select karein (ya 12×18 chunein).", true);
  }

  const chk = document.getElementById("chkGuides");
  const addGuides = chk ? !!chk.checked : true;

  try {
    const { plan, appliedBgLabel } = await runAutoSheetModalCore(photos, cfg, addGuides, "Auto Sheet Maker", null);
    selectedGalleryItems = [];
    updateTemplateFolderUI();
    updateSheetModeUI();
    renderPhotoGallery();

    const summary =
      plan.mode === "single" || plan.mode === "singleFull"
        ? `Sheet (${plan.single.tpl.name}) + ${appliedBgLabel} BG taiyar (No Groups)!`
        : `Sheet (${plan.left.tpl.name} + ${plan.right.tpl.name}) + ${appliedBgLabel} BG taiyar!`;
    setStatus(summary);
  } catch (err) {
    setStatus(`Auto Sheet error: ${err.message}`, true);
  }
}

function updateAutoAlbumButtonsUI(isRunning) {
  const buildBtn = document.getElementById("btnAutoBuildAlbum");
  const stopBtn = document.getElementById("btnStopAutoAlbum");
  const makeOneBtn = document.getElementById("btnMakeAutoSheet");
  if (buildBtn) {
    buildBtn.disabled = !!isRunning;
    buildBtn.textContent = isRunning ? "⏳ Building Album..." : "🚀 Auto Full Album";
  }
  if (stopBtn) {
    stopBtn.style.display = isRunning ? "block" : "none";
  }
  if (makeOneBtn) {
    makeOneBtn.disabled = !!isRunning;
  }
}

function requestStopAutoAlbum() {
  if (!autoAlbumRunning) return;
  autoAlbumAbortRequested = true;
  setStatus("Stopping after current sheet finish...", false);
}

async function runAutoFullAlbumBatch() {
  if (autoAlbumRunning || activeModalCommand) {
    return setStatus(`Pehle "${activeModalCommand || "Auto Full Album"}" complete hone dein.`, true);
  }

  if (templateEntries.length === 0) {
    await restoreOrLoadDefaultTemplateFolder();
    if (templateEntries.length === 0) {
      await pickTemplateFolder();
      if (templateEntries.length === 0) {
        return setStatus("Pehle Template PSD folder chunein.", true);
      }
    }
  }

  if (galleryEntries.length === 0) {
    await selectPhotoFolder(false);
    if (galleryEntries.length === 0) {
      return setStatus("Pehle Photo Browser mein kam se kam ek photo folder load karein.", true);
    }
  }

  let targetFolder = savedExportFolder || (await restoreSavedExportFolder());
  if (!targetFolder) {
    targetFolder = await chooseExportOutputFolder();
    if (!targetFolder) return setStatus("Auto Full Album ke liye Output Save folder zaroori hai.", true);
  }

  const batchCfg = getBatchAlbumConfig();
  const jobs = buildBatchSheetQueue(batchCfg.minP, batchCfg.maxP);
  if (jobs.length === 0) {
    return setStatus("Sabhi loaded photos pehle hi Used hain — naya folder add karein ya Reset Used dabayein.", true);
  }

  const uniqueFolderNames = new Set(jobs.map((j) => j.folderName));
  const splitBySubfolder = uniqueFolderNames.size > 1;
  const folderEntryCache = new Map();
  const folderNextNumCache = new Map();

  async function resolveJobOutputDirAndName(folderName) {
    let destFolder = targetFolder;
    let displaySub = "";
    if (splitBySubfolder) {
      const safeFolder = String(folderName || "Album").replace(/[\\/:*?"<>|]/g, "_").trim() || "Album";
      displaySub = safeFolder + "/";
      if (!folderEntryCache.has(safeFolder)) {
        let sub = null;
        try {
          sub = await targetFolder.getEntry(safeFolder);
        } catch (_) {
          sub = await targetFolder.createFolder(safeFolder);
        }
        folderEntryCache.set(safeFolder, sub || targetFolder);
      }
      destFolder = folderEntryCache.get(safeFolder);
    }

    const cacheKey = destFolder.nativePath || displaySub || "__ROOT__";
    if (!folderNextNumCache.has(cacheKey)) {
      const firstN = await getNextPsdNumberInFolder(destFolder, batchCfg.startNum);
      folderNextNumCache.set(cacheKey, firstN);
    }
    const n = folderNextNumCache.get(cacheKey);
    folderNextNumCache.set(cacheKey, n + 1);

    const fileName = `${String(n).padStart(2, "0")}.psd`;
    return { destFolder, fileName, labelPath: `${displaySub}${fileName}` };
  }

  const cfg = getTargetSheetConfig();
  const chk = document.getElementById("chkGuides");
  const addGuides = chk ? !!chk.checked : true;

  let builtCount = 0;
  let lastSavedFile = "";

  autoAlbumRunning = true;
  autoAlbumAbortRequested = false;
  updateAutoAlbumButtonsUI(true);

  try {
    for (let i = 0; i < jobs.length; i++) {
      if (autoAlbumAbortRequested) break;

      const job = jobs[i];
      const out = await resolveJobOutputDirAndName(job.folderName);

      setStatus(`Auto Album ${i + 1}/${jobs.length}: ${job.folderName} (${job.photos.length} photos) → ${out.labelPath}...`);

      await runAutoSheetModalCore(
        job.photos,
        cfg,
        addGuides,
        `Auto Full Album (${i + 1}/${jobs.length}: ${out.labelPath})`,
        { targetFolder: out.destFolder, fileName: out.fileName }
      );

      builtCount++;
      lastSavedFile = out.labelPath;

      // Refresh counters cleanly between sheets without blocking Stop button clicks
      updateTemplateFolderUI();
      updateGalleryCounters();
      renderPhotoGallery();

      await new Promise((r) => setTimeout(r, 60));
    }

    selectedGalleryItems = [];
    updateMultiBarUI();
    updateTemplateFolderUI();
    renderPhotoGallery();

    if (autoAlbumAbortRequested) {
      setStatus(`Stopped! ${builtCount}/${jobs.length} sheets "${targetFolder.name}" mein save ho chuki (last: ${lastSavedFile}).`);
    } else {
      setStatus(`Done! Poora album (${builtCount} sheets, last: ${lastSavedFile}) "${targetFolder.name}" mein save ho gaya!`);
    }
  } catch (err) {
    setStatus(`Auto Album paused (${builtCount} saved): ${err.message}`, true);
  } finally {
    autoAlbumRunning = false;
    autoAlbumAbortRequested = false;
    updateAutoAlbumButtonsUI(false);
  }
}

/* =========================================================
 * 4. BUILT-IN PHOTO BROWSER (MULTI-SELECT + DOUBLE-CLICK PLACE)
 * ========================================================= */
const IMAGE_EXTS = [".jpg", ".jpeg", ".png", ".tif", ".tiff", ".webp"];
let galleryEntries = [];
let folderNodes = [];
let usedPhotoPaths = new Set();
let selectedGalleryItems = [];
let focusedPhotoPath = null;
let activeNodeFilter = "__ALL__";
let thumbSizeMode = "md";
let galleryPage = 0;
let galleryListMode = false;
let galleryRenderToken = 0;
let browserExpanded = false;

function isImageFileName(name) {
  const lower = String(name || "").toLowerCase();
  for (let i = 0; i < IMAGE_EXTS.length; i++) {
    if (lower.endsWith(IMAGE_EXTS[i])) return true;
  }
  return false;
}

function toFileUrl(nativePath) {
  const normalized = String(nativePath || "").replace(/\\/g, "/").replace(/^\/+/, "");
  const parts = normalized.split("/").map((seg, idx) => {
    if (idx === 0 && /^[a-zA-Z]:$/.test(seg)) return seg;
    return encodeURIComponent(seg);
  });
  return "file:///" + parts.join("/");
}

function getJpegInfoFromBytes(bytes) {
  let orientation = 1;
  let width = 0;
  let height = 0;
  if (!bytes || bytes.length < 24 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    if (bytes && bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
      width = ((bytes[16] << 24) | (bytes[17] << 16) | (bytes[18] << 8) | bytes[19]) >>> 0;
      height = ((bytes[20] << 24) | (bytes[21] << 16) | (bytes[22] << 8) | bytes[23]) >>> 0;
    }
    return { orientation, width, height };
  }

  let offset = 2;
  const maxScan = Math.min(bytes.length - 4, 2097152);
  while (offset < maxScan) {
    if (bytes[offset] !== 0xff) break;
    while (offset < maxScan && bytes[offset] === 0xff) offset++;
    if (offset >= maxScan) break;
    const marker = bytes[offset++];
    if (marker === 0xda || marker === 0xd9) break;
    if (offset + 2 > bytes.length) break;
    const segLen = (bytes[offset] << 8) | bytes[offset + 1];
    if (segLen < 2) break;

    if (marker === 0xe1 && offset + 8 < bytes.length) {
      if (bytes[offset + 2] === 0x45 && bytes[offset + 3] === 0x78 && bytes[offset + 4] === 0x69 && bytes[offset + 5] === 0x66) {
        const tiff = offset + 8;
        if (tiff + 8 < bytes.length) {
          const little = bytes[tiff] === 0x49 && bytes[tiff + 1] === 0x49;
          const u16 = (p) => (little ? bytes[p] | (bytes[p + 1] << 8) : (bytes[p] << 8) | bytes[p + 1]);
          const u32 = (p) =>
            little
              ? bytes[p] | (bytes[p + 1] << 8) | (bytes[p + 2] << 16) | (bytes[p + 3] << 24)
              : (bytes[p] << 24) | (bytes[p + 1] << 16) | (bytes[p + 2] << 8) | bytes[p + 3];
          const ifdOffset = u32(tiff + 4);
          const ifd = tiff + ifdOffset;
          if (ifd + 2 < bytes.length) {
            const count = u16(ifd);
            for (let i = 0; i < count; i++) {
              const entryPos = ifd + 2 + i * 12;
              if (entryPos + 12 > bytes.length) break;
              if (u16(entryPos) === 0x0112) {
                orientation = u16(entryPos + 8);
                break;
              }
            }
          }
        }
      }
    } else if (
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    ) {
      if (offset + 7 <= bytes.length && width === 0) {
        height = (bytes[offset + 3] << 8) | bytes[offset + 4];
        width = (bytes[offset + 5] << 8) | bytes[offset + 6];
      }
    }
    offset += segLen;
  }
  return { orientation, width, height };
}

function extractExifThumbAndMeta(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  const info = getJpegInfoFromBytes(bytes);
  const orientation = info.orientation || 1;
  let w = info.width || 0;
  let h = info.height || 0;
  if (orientation === 5 || orientation === 6 || orientation === 7 || orientation === 8) {
    const tmp = w;
    w = h;
    h = tmp;
  }
  const isPortrait = h > 0 && w > 0 ? h > w : (orientation === 5 || orientation === 6 || orientation === 7 || orientation === 8);

  if (bytes.length < 20 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return { thumbBytes: null, orientation, isPortrait, width: w, height: h };
  }

  let offset = 2;
  const maxScan = Math.min(bytes.length - 4, 262144);
  while (offset < maxScan) {
    if (bytes[offset] !== 0xff) break;
    while (offset < maxScan && bytes[offset] === 0xff) offset++;
    if (offset >= maxScan) break;
    const marker = bytes[offset++];
    if (marker === 0xda || marker === 0xd9) break;
    if (offset + 2 > bytes.length) break;
    const segLen = (bytes[offset] << 8) | bytes[offset + 1];
    if (segLen < 2) break;

    if (marker === 0xe1) {
      const segStart = offset + 2;
      const segEnd = Math.min(offset + segLen, bytes.length);
      let thumbStart = -1;
      for (let i = segStart; i < segEnd - 3; i++) {
        if (bytes[i] === 0xff && bytes[i + 1] === 0xd8 && bytes[i + 2] === 0xff) {
          thumbStart = i;
          break;
        }
      }
      if (thumbStart !== -1) {
        let thumbEnd = -1;
        for (let j = segEnd - 2; j > thumbStart + 100; j--) {
          if (bytes[j] === 0xff && bytes[j + 1] === 0xd9) {
            thumbEnd = j + 2;
            break;
          }
        }
        if (thumbEnd > thumbStart + 1000) {
          return { thumbBytes: bytes.slice(thumbStart, thumbEnd), orientation, isPortrait, width: w, height: h };
        }
      }
    }
    offset += segLen;
  }
  return { thumbBytes: null, orientation, isPortrait, width: w, height: h };
}

const blobUrlCache = new Map();

function clearBlobUrlCache() {
  for (const url of blobUrlCache.values()) {
    try {
      if (url && url.startsWith("blob:")) URL.revokeObjectURL(url);
    } catch (_) {}
  }
  blobUrlCache.clear();
}

function getMimeTypeForName(name) {
  const low = String(name || "").toLowerCase();
  if (low.endsWith(".png")) return "image/png";
  if (low.endsWith(".webp")) return "image/webp";
  if (low.endsWith(".tif") || low.endsWith(".tiff")) return "image/tiff";
  return "image/jpeg";
}

async function getThumbObjectUrl(itemObj) {
  const key = itemObj.entry.nativePath;
  if (blobUrlCache.has(key)) return blobUrlCache.get(key);
  const srcEntry = itemObj.thumbEntry || itemObj.entry;
  try {
    const buf = await srcEntry.read({ format: uxp.storage.formats.binary });
    const blob = new Blob([buf], { type: getMimeTypeForName(srcEntry.name) });
    const objUrl = URL.createObjectURL(blob);
    blobUrlCache.set(key, objUrl);
    return objUrl;
  } catch (_) {
    return itemObj.thumbUrl;
  }
}

function getExifBaseDeg(orientation) {
  if (orientation === 6 || orientation === 5) return 90;
  if (orientation === 8 || orientation === 7) return 270;
  if (orientation === 3 || orientation === 4) return 180;
  return 0;
}

function renderUprightImageOnImg(imgEl, srcUrl, orientation, manualRot = 0) {
  imgEl.className = "photo-thumb";
  imgEl.style.width = "";
  imgEl.style.height = "";
  imgEl.style.maxWidth = "100%";
  imgEl.style.maxHeight = "100%";
  const totalDeg = (getExifBaseDeg(orientation) + (manualRot || 0) + 360) % 360;
  if (totalDeg === 90) imgEl.className = "photo-thumb rot-90";
  else if (totalDeg === 270) imgEl.className = "photo-thumb rot-270";
  else if (totalDeg === 180) imgEl.className = "photo-thumb rot-180";
  imgEl.src = srcUrl;
}

async function persistPhotoMetaPatch(itemObj) {
  if (!itemObj || !itemObj.folderEntry) return;
  try {
    let thumbsFolder = null;
    try {
      thumbsFolder = await itemObj.folderEntry.getEntry("_AC_Thumbs");
    } catch (_) {
      thumbsFolder = await itemObj.folderEntry.createFolder("_AC_Thumbs");
    }
    if (!thumbsFolder) return;
    let metaCache = {};
    try {
      const existing = await thumbsFolder.getEntry("_ac_meta_v2.json");
      if (existing && existing.isFile) {
        const raw = await existing.read({ format: uxp.storage.formats.utf8 });
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") metaCache = parsed;
      }
    } catch (_) {}
    const fileKey = itemObj.entry.name.toLowerCase();
    metaCache[fileKey] = {
      o: itemObj.orientation || 1,
      p: !!itemObj.isPortrait,
      mr: ((itemObj.manualRot || 0) + 360) % 360
    };
    const metaFile = await thumbsFolder.createFile("_ac_meta_v2.json", { overwrite: true });
    await metaFile.write(JSON.stringify(metaCache), { format: uxp.storage.formats.utf8 });
  } catch (_) {}
}

async function rotateBrowserPhotoItem(itemObj, degDelta = 90) {
  if (!itemObj) return;
  itemObj.manualRot = ((itemObj.manualRot || 0) + degDelta + 360) % 360;
  if (Math.abs(degDelta) % 180 === 90) {
    itemObj.isPortrait = !itemObj.isPortrait;
  }
  await persistPhotoMetaPatch(itemObj);
  updateSheetModeUI();
  renderPhotoGallery();
  setStatus(`"${itemObj.entry.name}" ab ${itemObj.isPortrait ? "Portrait (V)" : "Landscape (H)"} mode mein set hai (${itemObj.manualRot}°).`);
}

function measureImageDimensionsViaUrl(srcUrl) {
  return new Promise((resolve) => {
    try {
      const probe = new Image();
      probe.onload = () => resolve({ w: probe.naturalWidth || 0, h: probe.naturalHeight || 0 });
      probe.onerror = () => resolve({ w: 0, h: 0 });
      probe.src = srcUrl;
    } catch (_) {
      resolve({ w: 0, h: 0 });
    }
  });
}

async function detectPhotoOrientation(itemObj) {
  if (!itemObj || !itemObj.entry) return null;
  const lowerName = String(itemObj.entry.name || "").toLowerCase();
  let orientation = Number(itemObj.orientation) || 1;
  let width = 0;
  let height = 0;

  // Read JPEG/PNG headers first: this is fast and accounts for EXIF rotations
  // that make the displayed dimensions differ from the stored pixel dimensions.
  if (/\\.(jpe?g|png)$/.test(lowerName)) {
    try {
      const buf = await itemObj.entry.read({ format: uxp.storage.formats.binary });
      const info = getJpegInfoFromBytes(new Uint8Array(buf));
      orientation = info.orientation || 1;
      width = info.width || 0;
      height = info.height || 0;
    } catch (_) {}
  }

  // TIFF/WebP and malformed/metadata-stripped JPEGs fall back to actual decoded
  // dimensions from the same image source used by the gallery preview.
  if (!(width > 0 && height > 0)) {
    try {
      const url = await getThumbObjectUrl(itemObj);
      const dims = await measureImageDimensionsViaUrl(url);
      width = dims.w;
      height = dims.h;
      // Browser-decoded dimensions already reflect display orientation.
      if (width > 0 && height > 0) orientation = 1;
    } catch (_) {}
  } else if ([5, 6, 7, 8].includes(orientation)) {
    [width, height] = [height, width];
  }

  if (!(width > 0 && height > 0)) return null;
  let isPortrait = height > width;
  if (Math.abs(Number(itemObj.manualRot) || 0) % 180 === 90) isPortrait = !isPortrait;
  return { orientation, isPortrait, width, height };
}

async function autoFixPortraitOrientations() {
  if (galleryEntries.length === 0) {
    return setStatus("Pehle Photo Browser mein folder load karein.", true);
  }

  // Agar user ne specific tedhi photos select ki hain, to unhe seedha 90° Portrait rotate kar do
  if (selectedGalleryItems.length > 0) {
    let fixedSel = 0;
    for (let i = 0; i < selectedGalleryItems.length; i++) {
      const it = selectedGalleryItems[i];
      it.manualRot = ((it.manualRot || 0) + 90) % 360;
      it.isPortrait = !it.isPortrait;
      await persistPhotoMetaPatch(it);
      fixedSel++;
    }
    updateSheetModeUI();
    renderPhotoGallery();
    return setStatus(`${fixedSel} selected photos 90° rotate karke Portrait/Orientation update kar diya!`);
  }

  // Re-read every image type; older metadata cache may have stored the wrong
  // orientation, and TIFF/WebP do not carry JPEG SOF dimensions.
  setStatus(`EXIF & Portrait check chal raha hai (${galleryEntries.length} photos)...`);
  let autoConverted = 0;
  let totalPortrait = 0;

  for (let i = 0; i < galleryEntries.length; i++) {
    const it = galleryEntries[i];
    let changed = false;
    const detected = await detectPhotoOrientation(it);
    if (detected) {
      if (it.orientation !== detected.orientation || it.isPortrait !== detected.isPortrait) {
        it.orientation = detected.orientation;
        it.isPortrait = detected.isPortrait;
        changed = true;
      }
    }

    if (changed) {
      autoConverted++;
      await persistPhotoMetaPatch(it);
    }
    if (it.isPortrait) totalPortrait++;
  }

  updateSheetModeUI();
  renderPhotoGallery();
  setStatus(
    `Portrait check complete: ${totalPortrait}V + ${galleryEntries.length - totalPortrait}H ready (${autoConverted} updated). Tedhi photo par ↻ dabayein!`
  );
}

async function ensureExplorerThumbnails(folder, imageFiles) {
  let thumbsFolder = null;
  try {
    thumbsFolder = await folder.getEntry("_AC_Thumbs");
  } catch (_) {
    try {
      thumbsFolder = await folder.createFolder("_AC_Thumbs");
    } catch (__) {
      thumbsFolder = null;
    }
  }

  const existingThumbs = new Map();
  let metaCache = {};
  let metaDirty = false;
  if (thumbsFolder) {
    try {
      const tEntries = await thumbsFolder.getEntries();
      for (const te of tEntries) {
        if (!te.isFile) continue;
        if (te.name === "_ac_meta_v2.json") {
          try {
            const raw = await te.read({ format: uxp.storage.formats.utf8 });
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === "object") metaCache = parsed;
          } catch (_) {}
        } else {
          existingThumbs.set(te.name.toLowerCase(), te);
        }
      }
    } catch (_) {}
  }

  const results = [];
  let createdCount = 0;

  for (let i = 0; i < imageFiles.length; i++) {
    const fileEntry = imageFiles[i];
    const baseName = fileEntry.name.replace(/\.[^.]+$/, "");
    const thumbFileName = `${baseName}_thumb.jpg`;
    const thumbKey = thumbFileName.toLowerCase();
    const fileKey = fileEntry.name.toLowerCase();

    const origFileUrl = toFileUrl(fileEntry.nativePath);
    let thumbUrl = origFileUrl;
    let thumbEntry = null;
    let orientation = 1;
    let isPortrait = false;
    let hasDecodedDimensions = false;
    const lowerName = fileEntry.name.toLowerCase();

    const cached = metaCache[fileKey];
    const hasCachedThumb = !!(thumbsFolder && existingThumbs.has(thumbKey));
    let manualRot = 0;

    if (cached && typeof cached === "object" && typeof cached.o === "number") {
      orientation = cached.o;
      isPortrait = !!cached.p;
      manualRot = typeof cached.mr === "number" ? ((cached.mr % 360) + 360) % 360 : 0;
      if (hasCachedThumb) {
        thumbEntry = existingThumbs.get(thumbKey);
        thumbUrl = toFileUrl(thumbEntry.nativePath);
      }
    } else if (lowerName.endsWith(".jpg") || lowerName.endsWith(".jpeg") || lowerName.endsWith(".png")) {
      try {
        const buf = await fileEntry.read({ format: uxp.storage.formats.binary });
        const info = extractExifThumbAndMeta(buf);
        orientation = info.orientation || 1;
        isPortrait = !!info.isPortrait;
        hasDecodedDimensions = info.width > 0 && info.height > 0;
        metaCache[fileKey] = { o: orientation, p: isPortrait, mr: 0 };
        metaDirty = true;
        if (thumbsFolder) {
          if (hasCachedThumb) {
            thumbEntry = existingThumbs.get(thumbKey);
            thumbUrl = toFileUrl(thumbEntry.nativePath);
          } else if (info.thumbBytes) {
            const newThumb = await thumbsFolder.createFile(thumbFileName, { overwrite: true });
            await newThumb.write(info.thumbBytes, { format: uxp.storage.formats.binary });
            thumbEntry = newThumb;
            thumbUrl = toFileUrl(newThumb.nativePath);
            createdCount++;
          }
        }
      } catch (_) {}
    }

    if (!cached && !hasDecodedDimensions) {
      const detected = await detectPhotoOrientation({ entry: fileEntry, thumbEntry, thumbUrl, orientation, manualRot });
      if (detected) {
        orientation = detected.orientation;
        isPortrait = detected.isPortrait;
        metaCache[fileKey] = { o: orientation, p: isPortrait, mr: manualRot };
        metaDirty = true;
      }
    }

    results.push({ entry: fileEntry, folderEntry: folder, thumbEntry, thumbUrl, origFileUrl, orientation, isPortrait, manualRot });
    if (i > 0 && i % 15 === 0) {
      setStatus(`Thumbnails taiyar ho rahe hain: ${i}/${imageFiles.length}...`);
    }
  }

  if (thumbsFolder && metaDirty) {
    try {
      const metaFile = await thumbsFolder.createFile("_ac_meta_v2.json", { overwrite: true });
      await metaFile.write(JSON.stringify(metaCache), { format: uxp.storage.formats.utf8 });
    } catch (_) {}
  }
  return { results, createdCount };
}

function getFilteredGalleryEntries() {
  const hideChk = document.getElementById("chkHideUsed");
  const hideUsed = hideChk ? !!hideChk.checked : false;
  return galleryEntries.filter((item) => {
    if (hideUsed && usedPhotoPaths.has(item.entry.nativePath)) return false;
    if (activeNodeFilter !== "__ALL__") {
      const activeNode = folderNodes.find((n) => n.id === activeNodeFilter);
      if (activeNode && activeNode.isRoot) {
        if (item.rootId !== activeNode.id) return false;
      } else {
        if (item.nodeId !== activeNodeFilter) return false;
      }
    }
    return true;
  });
}

function removeFolderNodeFromPlugin(nodeId) {
  const target = folderNodes.find((n) => n.id === nodeId);
  if (!target) return;
  if (target.isRoot) {
    folderNodes = folderNodes.filter((n) => n.rootId !== nodeId);
    galleryEntries = galleryEntries.filter((p) => p.rootId !== nodeId);
    selectedGalleryItems = selectedGalleryItems.filter((p) => p.rootId !== nodeId);
  } else {
    folderNodes = folderNodes.filter((n) => n.id !== nodeId);
    galleryEntries = galleryEntries.filter((p) => p.nodeId !== nodeId);
    selectedGalleryItems = selectedGalleryItems.filter((p) => p.nodeId !== nodeId);
  }
  if (activeNodeFilter === nodeId || !folderNodes.some((n) => n.id === activeNodeFilter)) {
    activeNodeFilter = "__ALL__";
  }
  galleryPage = 0;
  renderFolderTreeUI();
  renderPhotoGallery();
  updateSheetModeUI();
}

function removeSinglePhotoFromPlugin(nativePath) {
  galleryEntries = galleryEntries.filter((p) => p.entry.nativePath !== nativePath);
  selectedGalleryItems = selectedGalleryItems.filter((p) => p.entry.nativePath !== nativePath);
  if (focusedPhotoPath === nativePath) focusedPhotoPath = null;
  renderFolderTreeUI();
  renderPhotoGallery();
  updateSheetModeUI();
}

function renderFolderTreeUI() {
  const box = document.getElementById("folderTreeBox");
  const clearBtn = document.getElementById("btnClearAllFolders");
  const sizeBar = document.getElementById("sizeCtrlBar");
  if (clearBtn) clearBtn.style.display = folderNodes.length > 0 ? "block" : "none";
  if (sizeBar) sizeBar.style.display = galleryEntries.length > 0 ? "flex" : "none";
  if (!box) return;

  if (folderNodes.length === 0) {
    box.style.display = "none";
    box.innerHTML = "";
    return;
  }
  box.style.display = "block";
  box.innerHTML = "";

  if (folderNodes.length > 1) {
    const allRow = document.createElement("div");
    allRow.className = "ft-row" + (activeNodeFilter === "__ALL__" ? " active" : "");
    const allLbl = document.createElement("span");
    allLbl.className = "ft-name";
    allLbl.textContent = `📁 All Folders (${galleryEntries.length})`;
    allRow.appendChild(allLbl);
    allRow.addEventListener("click", () => {
      activeNodeFilter = "__ALL__";
      galleryPage = 0;
      renderFolderTreeUI();
      renderPhotoGallery();
    });
    box.appendChild(allRow);
  }

  const roots = folderNodes.filter((n) => n.isRoot);
  for (let r = 0; r < roots.length; r++) {
    const rootNode = roots[r];
    const rootTotalCount = galleryEntries.filter((p) => p.rootId === rootNode.id).length;
    const subs = folderNodes.filter((n) => !n.isRoot && n.rootId === rootNode.id);
    const hasSubs = subs.length > 0;

    const rRow = document.createElement("div");
    rRow.className = "ft-row" + (activeNodeFilter === rootNode.id ? " active" : "");

    const arrowSpan = document.createElement("span");
    arrowSpan.className = "ft-arrow";
    arrowSpan.textContent = hasSubs ? (rootNode.expanded ? "▾" : "▸") : " ";

    const rName = document.createElement("span");
    rName.className = "ft-name";
    rName.textContent = `📂 ${rootNode.name} (${rootTotalCount})`;
    rName.title = rootNode.name;

    const rDel = document.createElement("span");
    rDel.className = "ft-del-btn";
    rDel.textContent = "✕";
    rDel.addEventListener("click", (ev) => {
      ev.stopPropagation();
      removeFolderNodeFromPlugin(rootNode.id);
    });

    rRow.appendChild(arrowSpan);
    rRow.appendChild(rName);
    rRow.appendChild(rDel);
    rRow.addEventListener("click", () => {
      if (hasSubs) rootNode.expanded = !rootNode.expanded;
      activeNodeFilter = rootNode.id;
      galleryPage = 0;
      renderFolderTreeUI();
      renderPhotoGallery();
    });
    box.appendChild(rRow);

    if (hasSubs && rootNode.expanded) {
      for (let s = 0; s < subs.length; s++) {
        const subNode = subs[s];
        const subCount = galleryEntries.filter((p) => p.nodeId === subNode.id).length;
        const sRow = document.createElement("div");
        sRow.className = "ft-row ft-sub" + (activeNodeFilter === subNode.id ? " active" : "");
        const sName = document.createElement("span");
        sName.className = "ft-name";
        sName.textContent = `↳ ${subNode.name} (${subCount})`;
        const sDel = document.createElement("span");
        sDel.className = "ft-del-btn";
        sDel.textContent = "✕";
        sDel.addEventListener("click", (ev) => {
          ev.stopPropagation();
          removeFolderNodeFromPlugin(subNode.id);
        });
        sRow.appendChild(sName);
        sRow.appendChild(sDel);
        sRow.addEventListener("click", () => {
          activeNodeFilter = subNode.id;
          galleryPage = 0;
          renderFolderTreeUI();
          renderPhotoGallery();
        });
        box.appendChild(sRow);
      }
    }
  }
}

function updateGalleryCounters() {
  const countLbl = document.getElementById("lblFolderCount");
  if (!countLbl) return;
  const filtered = getFilteredGalleryEntries();
  countLbl.textContent =
    galleryEntries.length > 0
      ? `Photos: ${filtered.length}/${galleryEntries.length} (Used: ${usedPhotoPaths.size})`
      : "No folder selected";
}

function updateMultiBarUI() {
  const bar = document.getElementById("multiSelectBar");
  const btn = document.getElementById("btnPlaceMultiPhotos");
  updateSheetModeUI();
  if (!bar || !btn) return;
  if (selectedGalleryItems.length > 0) {
    bar.style.display = "flex";
    const doc = app.activeDocument;
    const frameCount = doc && doc.activeLayers ? doc.activeLayers.length : 0;
    btn.textContent =
      frameCount > 1
        ? `Place ${selectedGalleryItems.length}/${frameCount} Photos`
        : `Place Selected (${selectedGalleryItems.length})`;
  } else {
    bar.style.display = "none";
  }
}

async function removeExistingClippedPhotos(targetFrame) {
  const siblings = targetFrame.parent ? targetFrame.parent.layers : app.activeDocument.layers;
  const frameIdx = siblings.findIndex((l) => l.id === targetFrame.id);
  if (frameIdx <= 0) return 0;

  const toDelete = [];
  for (let i = frameIdx - 1; i >= 0; i--) {
    const candidate = siblings[i];
    const clipped = await isLayerClipped(candidate.id);
    if (!clipped) break;
    const k = String(candidate.kind || "").toLowerCase();
    if (k === "smartobject" || k === "pixel" || k === "normal" || k === "") {
      toDelete.push(candidate);
    }
  }
  for (const oldLayer of toDelete) {
    await oldLayer.delete();
  }
  return toDelete.length;
}

async function placeSinglePhotoIntoFrame(fileEntry, activeLayer, photoMeta = null) {
  const token = await fs.createSessionToken(fileEntry);
  let targetFrame = activeLayer;
  const clipped = await isLayerClipped(activeLayer.id);
  if (clipped) {
    const pair = await resolveClippedPair(activeLayer);
    if (pair && pair.frame) targetFrame = pair.frame;
  }

  const frameBox = getBoundsPx(targetFrame);
  await removeExistingClippedPhotos(targetFrame);
  await selectLayerById(targetFrame.id);

  await action.batchPlay(
    [
      {
        _obj: "placeEvent",
        null: { _path: token, _kind: "local" },
        freeTransformCenterState: { _enum: "quadCenterState", _value: "QCSAverage" },
        offset: {
          _obj: "offset",
          horizontal: { _unit: "pixelsUnit", _value: 0 },
          vertical: { _unit: "pixelsUnit", _value: 0 }
        }
      }
    ],
    {}
  );

  let placedLayer = app.activeDocument.activeLayers[0];
  if (!placedLayer) throw new Error("Placed photo layer nahi mili");

  if (placedLayer.kind !== "smartObject") {
    await selectLayerById(placedLayer.id);
    await action.batchPlay([{ _obj: "newPlacedLayer" }], {});
    placedLayer = app.activeDocument.activeLayers[0];
  }

  if (photoMeta && photoMeta.manualRot) {
    await rotateLayerSafely(placedLayer, photoMeta.manualRot);
  } else if (photoMeta && photoMeta.isPortrait) {
    const curBounds = getBoundsPx(placedLayer);
    if (curBounds.width > curBounds.height * 1.02) {
      const autoDeg = photoMeta.orientation === 8 || photoMeta.orientation === 7 ? -90 : 90;
      await rotateLayerSafely(placedLayer, autoDeg);
    }
  }

  await placedLayer.move(targetFrame, constants.ElementPlacement.PLACEBEFORE);
  await setClippingMask(placedLayer.id, true);
  await fitLayerToBox(placedLayer, frameBox, 1.005);
}

async function placeMultiplePhotosInSelectedFrames() {
  const doc = app.activeDocument;
  if (!doc) return setStatus("Pehle koi album sheet kholein.", true);
  const frames = (doc.activeLayers || []).slice();
  if (frames.length === 0) return setStatus("Pehle frames select karein.", true);
  if (selectedGalleryItems.length === 0) return;

  const count = Math.min(frames.length, selectedGalleryItems.length);
  try {
    await core.executeAsModal(
      async () => {
        for (let i = 0; i < count; i++) {
          setStatus(`Placing ${i + 1}/${count}: ${selectedGalleryItems[i].entry.name}...`);
          await placeSinglePhotoIntoFrame(selectedGalleryItems[i].entry, frames[i], selectedGalleryItems[i]);
          usedPhotoPaths.add(selectedGalleryItems[i].entry.nativePath);
        }
      },
      { commandName: `Place ${count} Photos in Frames` }
    );
    selectedGalleryItems = [];
    updateMultiBarUI();
    renderPhotoGallery();
    setStatus(`${count} frames mein photos Smart Object + Clipping Mask ke saath lag gayi!`);
  } catch (err) {
    setStatus(`Multi place error: ${err.message}`, true);
  }
}

/* Single click toggles photo multi-selection for Auto Sheet Maker (and manual multi-frame placement) */
function handleGallerySingleClick(itemObj) {
  focusedPhotoPath = itemObj.entry.nativePath;
  const existingIdx = selectedGalleryItems.findIndex(
    (x) => x.entry.nativePath === itemObj.entry.nativePath
  );
  if (existingIdx >= 0) {
    selectedGalleryItems.splice(existingIdx, 1);
  } else {
    selectedGalleryItems.push(itemObj);
  }
  updateMultiBarUI();
  renderPhotoGallery();

  if (selectedGalleryItems.length > 0) {
    let vc = 0;
    let hc = 0;
    for (let i = 0; i < selectedGalleryItems.length; i++) {
      if (selectedGalleryItems[i].isPortrait) vc++;
      else hc++;
    }
    setStatus(`${selectedGalleryItems.length} selected (${vc}V + ${hc}H) — "Make Auto Sheet" dabayein!`);
  } else {
    setStatus(`Focused: ${itemObj.entry.name} — Double-Click se active frame mein lagayein.`);
  }
}

async function handleGalleryDoubleClick(itemObj, tileEl) {
  const doc = app.activeDocument;
  if (!doc) return setStatus("Pehle koi album sheet kholein.", true);
  const sel = doc.activeLayers || [];
  if (sel.length === 0) return setStatus("Sheet par pehle Frame layer select karein.", true);

  try {
    setStatus(`Placing "${itemObj.entry.name}"...`);
    await core.executeAsModal(
      async () => {
        await placeSinglePhotoIntoFrame(itemObj.entry, sel[0], itemObj);
      },
      { commandName: `Place Photo: ${itemObj.entry.name}` }
    );
    usedPhotoPaths.add(itemObj.entry.nativePath);
    const hideChk = document.getElementById("chkHideUsed");
    if (hideChk && hideChk.checked) {
      if (tileEl && tileEl.parentNode) tileEl.parentNode.removeChild(tileEl);
    } else if (tileEl && !tileEl.classList.contains("used")) {
      tileEl.classList.add("used");
      if (!galleryListMode) {
        const badge = document.createElement("div");
        badge.className = "used-tag";
        badge.textContent = "✓";
        tileEl.appendChild(badge);
      } else {
        const tag = tileEl.querySelector(".list-tag");
        if (tag) tag.textContent = "✓ ";
      }
    }
    updateGalleryCounters();
    setStatus(`${itemObj.entry.name} (Smart Object) fit ho gaya!`);
  } catch (err) {
    setStatus(`Photo place error: ${err.message}`, true);
  }
}

function getPageSizeForMode() {
  const mult = browserExpanded ? 2 : 1;
  if (galleryListMode) return 24 * mult;
  if (thumbSizeMode === "sm") return 16 * mult;
  if (thumbSizeMode === "lg") return 8 * mult;
  return 12 * mult;
}

function toggleBrowserExpand() {
  browserExpanded = !browserExpanded;
  const root = document.getElementById("panelRoot");
  const btn = document.getElementById("btnExpandBrowser");
  if (root) {
    if (browserExpanded) root.classList.add("browser-expanded");
    else root.classList.remove("browser-expanded");
  }
  if (btn) {
    btn.textContent = browserExpanded ? "⤡ Normal" : "⤢ Expand";
  }
  galleryPage = 0;
  renderPhotoGallery();
}

function renderPhotoGallery() {
  const grid = document.getElementById("photoGrid");
  const pager = document.getElementById("galleryPager");
  const pageInfo = document.getElementById("lblPageInfo");
  if (!grid) return;

  galleryRenderToken++;
  const myToken = galleryRenderToken;
  const filtered = getFilteredGalleryEntries();
  const pageSize = getPageSizeForMode();
  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  if (galleryPage >= totalPages) galleryPage = totalPages - 1;
  if (galleryPage < 0) galleryPage = 0;

  grid.innerHTML = "";
  updateGalleryCounters();
  updateMultiBarUI();
  if (pager) pager.style.display = galleryEntries.length > 0 ? "flex" : "none";
  if (pageInfo) pageInfo.textContent = `${galleryPage + 1} / ${totalPages}`;

  const start = galleryPage * pageSize;
  const slice = filtered.slice(start, start + pageSize);

  if (galleryListMode) {
    for (let i = 0; i < slice.length; i++) {
      const itemObj = slice[i];
      const entry = itemObj.entry;
      const isUsed = usedPhotoPaths.has(entry.nativePath);
      const selIdx = selectedGalleryItems.findIndex((x) => x.entry.nativePath === entry.nativePath);
      const isFocused = focusedPhotoPath === entry.nativePath;

      const item = document.createElement("div");
      item.className = "photo-list-item" + (isUsed ? " used" : "") + (selIdx >= 0 ? " selected" : "") + (isFocused ? " focused" : "");

      const nm = document.createElement("span");
      nm.style.flex = "1";
      nm.style.overflow = "hidden";
      nm.style.whiteSpace = "nowrap";
      nm.textContent = `${selIdx >= 0 ? `[${selIdx + 1}] ` : ""}${itemObj.isPortrait ? "[V] " : "[H] "}${entry.name}`;

      const rightWrap = document.createElement("span");
      rightWrap.style.display = "flex";
      rightWrap.style.alignItems = "center";

      const tag = document.createElement("span");
      tag.className = "list-tag";
      tag.textContent = isUsed ? "✓ " : "";

      const rotBtn = document.createElement("span");
      rotBtn.className = "ft-del-btn";
      rotBtn.style.marginRight = "4px";
      rotBtn.textContent = "↻";
      rotBtn.title = "Rotate 90° (Portrait / Landscape fix)";
      rotBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        rotateBrowserPhotoItem(itemObj, 90);
      });

      const delBtn = document.createElement("span");
      delBtn.className = "ft-del-btn";
      delBtn.textContent = "✕";
      delBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        removeSinglePhotoFromPlugin(entry.nativePath);
      });

      rightWrap.appendChild(tag);
      rightWrap.appendChild(rotBtn);
      rightWrap.appendChild(delBtn);
      item.appendChild(nm);
      item.appendChild(rightWrap);
      item.addEventListener("click", () => handleGallerySingleClick(itemObj));
      item.addEventListener("dblclick", () => handleGalleryDoubleClick(itemObj, item));
      grid.appendChild(item);
    }
    return;
  }

  const imgQueue = [];
  for (let i = 0; i < slice.length; i++) {
    const itemObj = slice[i];
    const entry = itemObj.entry;
    const isUsed = usedPhotoPaths.has(entry.nativePath);
    const selIdx = selectedGalleryItems.findIndex((x) => x.entry.nativePath === entry.nativePath);
    const isFocused = focusedPhotoPath === entry.nativePath;

    const tile = document.createElement("div");
    tile.className =
      `photo-tile sz-${thumbSizeMode}` +
      (isUsed ? " used" : "") +
      (selIdx >= 0 ? " selected" : "") +
      (isFocused ? " focused" : "");
    tile.title = `${entry.name} (${itemObj.isPortrait ? "Vertical" : "Horizontal"})`;

    const wrap = document.createElement("div");
    wrap.className = "photo-thumb-wrap";
    const img = document.createElement("img");
    img.className = "photo-thumb";
    wrap.appendChild(img);
    tile.appendChild(wrap);
    imgQueue.push({ img, itemObj, orientation: itemObj.orientation, manualRot: itemObj.manualRot || 0 });

    if (selIdx >= 0) {
      const selBadge = document.createElement("div");
      selBadge.className = "sel-tag";
      selBadge.textContent = String(selIdx + 1);
      tile.appendChild(selBadge);
    }
    if (isUsed) {
      const badge = document.createElement("div");
      badge.className = "used-tag";
      badge.textContent = "✓";
      tile.appendChild(badge);
    }

    const rotTile = document.createElement("div");
    rotTile.className = "tile-rot-btn";
    rotTile.textContent = "↻";
    rotTile.title = "Rotate 90° (Portrait / Landscape fix)";
    rotTile.addEventListener("click", (ev) => {
      ev.stopPropagation();
      rotateBrowserPhotoItem(itemObj, 90);
    });
    tile.appendChild(rotTile);

    const delTile = document.createElement("div");
    delTile.className = "photo-del-tile";
    delTile.textContent = "✕";
    delTile.addEventListener("click", (ev) => {
      ev.stopPropagation();
      removeSinglePhotoFromPlugin(entry.nativePath);
    });
    tile.appendChild(delTile);

    const nm = document.createElement("div");
    nm.className = "photo-name";
    nm.textContent = entry.name.replace(/\.[^.]+$/, "");
    tile.appendChild(nm);

    tile.addEventListener("click", () => handleGallerySingleClick(itemObj));
    tile.addEventListener("dblclick", () => handleGalleryDoubleClick(itemObj, tile));
    grid.appendChild(tile);
  }

  let qIdx = 0;
  async function loadNextThumb() {
    if (myToken !== galleryRenderToken || qIdx >= imgQueue.length) return;
    const item = imgQueue[qIdx++];
    const url = await getThumbObjectUrl(item.itemObj);
    if (myToken !== galleryRenderToken) return;
    renderUprightImageOnImg(item.img, url, item.orientation, item.manualRot);
    setTimeout(loadNextThumb, 15);
  }
  loadNextThumb();
}

async function scanFolderHierarchy(folderEntry, rootId, rootName, parentNodeId, isRootNode, accItems, accNodes) {
  const entries = await folderEntry.getEntries();
  const imageFiles = [];
  const subFolders = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e.isFile) {
      if (isImageFileName(e.name)) imageFiles.push(e);
    } else if (e.isFolder) {
      if (e.name !== "_AC_Thumbs" && e.name !== "_SAP_Thumbs" && !e.name.startsWith(".")) {
        subFolders.push(e);
      }
    }
  }
  imageFiles.sort((a, b) => a.name.localeCompare(b.name));
  subFolders.sort((a, b) => a.name.localeCompare(b.name));

  const thisNodeId = folderEntry.nativePath;
  accNodes.push({ id: thisNodeId, rootId, name: folderEntry.name, isRoot: isRootNode, parentId: parentNodeId, expanded: true });

  let createdTotal = 0;
  if (imageFiles.length > 0) {
    setStatus(`Scanning "${folderEntry.name}" (${imageFiles.length} photos)...`);
    const { results, createdCount } = await ensureExplorerThumbnails(folderEntry, imageFiles);
    createdTotal += createdCount;
    for (let j = 0; j < results.length; j++) {
      results[j].rootId = rootId;
      results[j].rootName = rootName;
      results[j].nodeId = thisNodeId;
      results[j].subName = folderEntry.name;
      accItems.push(results[j]);
    }
  }
  for (let k = 0; k < subFolders.length; k++) {
    createdTotal += await scanFolderHierarchy(subFolders[k], rootId, rootName, thisNodeId, false, accItems, accNodes);
  }
  return createdTotal;
}

async function selectPhotoFolder(appendMode = false) {
  try {
    const folder = await fs.getFolder();
    if (!folder) return setStatus("Folder selection cancel kiya gaya.");
    const rootId = folder.nativePath;
    if (appendMode && folderNodes.some((n) => n.id === rootId)) {
      return setStatus(`"${folder.name}" folder pehle se add hai!`);
    }
    setStatus(`"${folder.name}" scan ho raha hai...`);
    const newItems = [];
    const newNodes = [];
    await scanFolderHierarchy(folder, rootId, folder.name, null, true, newItems, newNodes);

    if (!appendMode) {
      clearBlobUrlCache();
      galleryEntries = newItems;
      folderNodes = newNodes;
      selectedGalleryItems = [];
      focusedPhotoPath = null;
      activeNodeFilter = "__ALL__";
    } else {
      const existingPaths = new Set(galleryEntries.map((x) => x.entry.nativePath));
      for (let i = 0; i < newItems.length; i++) {
        if (!existingPaths.has(newItems[i].entry.nativePath)) galleryEntries.push(newItems[i]);
      }
      const existingNodeIds = new Set(folderNodes.map((n) => n.id));
      for (let j = 0; j < newNodes.length; j++) {
        if (!existingNodeIds.has(newNodes[j].id)) folderNodes.push(newNodes[j]);
      }
    }
    galleryPage = 0;
    renderFolderTreeUI();
    renderPhotoGallery();
    setStatus(`"${folder.name}" (${galleryEntries.length} photos) load ho gaya!`);
  } catch (err) {
    setStatus(`Folder error: ${err.message}`, true);
  }
}

function setThumbPreviewSize(sz) {
  thumbSizeMode = sz;
  galleryPage = 0;
  ["sm", "md", "lg"].forEach((k) => {
    const btn = document.getElementById("btnThumb" + k.charAt(0).toUpperCase() + k.slice(1));
    if (btn) {
      if (k === sz) btn.classList.add("active");
      else btn.classList.remove("active");
    }
  });
  renderPhotoGallery();
}

/* =========================================================
 * 5. SAVE & BATCH EXPORT (PSD+JPG, PSD->JPG, MULTI->PDF)
 * ========================================================= */
let savedExportFolder = null;

function updateExportFolderLabel(nameText) {
  const lbl = document.getElementById("lblExportFolder");
  if (!lbl) return;
  lbl.textContent = nameText ? `Output: ${nameText}` : "Output: Not set";
}

async function restoreSavedExportFolder() {
  try {
    const token = localStorage.getItem(EXPORT_FOLDER_TOKEN_KEY);
    if (!token) {
      updateExportFolderLabel(null);
      return null;
    }
    const entry = await fs.getEntryForPersistentToken(token);
    if (entry && entry.isFolder) {
      savedExportFolder = entry;
      updateExportFolderLabel(entry.name || localStorage.getItem(EXPORT_FOLDER_NAME_KEY) || "Selected");
      return entry;
    }
  } catch (_) {
    try {
      localStorage.removeItem(EXPORT_FOLDER_TOKEN_KEY);
      localStorage.removeItem(EXPORT_FOLDER_NAME_KEY);
    } catch (__) {}
  }
  savedExportFolder = null;
  updateExportFolderLabel(null);
  return null;
}

async function chooseExportOutputFolder() {
  try {
    const folder = await fs.getFolder();
    if (!folder) return null;
    savedExportFolder = folder;
    try {
      const token = await fs.createPersistentToken(folder);
      localStorage.setItem(EXPORT_FOLDER_TOKEN_KEY, token);
      localStorage.setItem(EXPORT_FOLDER_NAME_KEY, folder.name || "Output");
    } catch (_) {}
    updateExportFolderLabel(folder.name || "Selected");
    setStatus(`Output folder set: "${folder.name}"`);
    return folder;
  } catch (err) {
    setStatus(`Output folder error: ${err.message}`, true);
    return null;
  }
}

async function getNextPsdNumberInFolder(targetFolder, defaultStartNum = 1) {
  const existingEntries = await targetFolder.getEntries();
  let maxNum = null;
  for (let i = 0; i < existingEntries.length; i++) {
    const e = existingEntries[i];
    if (!e.isFile || !e.name.toLowerCase().endsWith(".psd")) continue;
    const base = e.name.replace(/\.psd$/i, "");
    const m = base.match(/^(\d+)(?:\D.*)?$/);
    if (m) {
      const n = parseInt(m[1], 10);
      if (!Number.isNaN(n) && (maxNum === null || n > maxNum)) {
        maxNum = n;
      }
    }
  }
  if (maxNum === null) return Math.max(0, defaultStartNum);
  return maxNum + 1;
}

async function saveDocAsPsdAndClose(doc, targetFolder, fileName) {
  const psdFile = await targetFolder.createFile(fileName, { overwrite: true });
  const psdToken = await fs.createSessionToken(psdFile);
  await action.batchPlay(
    [
      {
        _obj: "save",
        as: { _obj: "photoshop35Format", maximizeCompatibility: true },
        in: { _path: psdToken, _kind: "local" },
        documentID: doc.id,
        lowerCase: true,
        copy: false
      }
    ],
    { dialogOptions: "dontDisplay" }
  );
  await safeCloseDocWithoutSaving(doc);
}

async function saveCurrentPsdNumberedOnly() {
  const doc = app.activeDocument;
  if (!doc) return setStatus("Pehle koi PSD sheet ya photo kholein.", true);

  let targetFolder = savedExportFolder || (await restoreSavedExportFolder());
  if (!targetFolder) {
    targetFolder = await chooseExportOutputFolder();
    if (!targetFolder) return setStatus("Save PSD cancel kiya gaya.");
  }

  try {
    const batchCfg = getBatchAlbumConfig();
    const nextNum = await getNextPsdNumberInFolder(targetFolder, batchCfg.startNum);
    const fileBase = String(nextNum).padStart(2, "0");
    const fileName = `${fileBase}.psd`;

    await core.executeAsModal(
      async () => {
        setStatus(`Saving ${fileName}...`);
        await saveDocAsPsdAndClose(doc, targetFolder, fileName);
      },
      { commandName: `Save PSD (${fileName}) & Close` }
    );
    setStatus(`Saved "${targetFolder.name}/${fileName}" aur file close ho gayi!`);
  } catch (err) {
    setStatus(`Save PSD error: ${err.message}`, true);
  }
}

/* =========================================================
 * 6. UI INITIALIZATION & ENTRYPOINT SETUP
 * ========================================================= */
let uiInitialized = false;

function initUI() {
  if (uiInitialized) return;
  const bind = (id, evt, fn) => {
    const el = document.getElementById(id);
    if (el) el.addEventListener(evt, fn);
  };

  // Auto Sheet controls
  bind("btnPickTemplateFolder", "click", () => pickTemplateFolder(false));
  bind("btnAddTemplateFolder", "click", () => pickTemplateFolder(true));
  bind("btnResetTemplatePool", "click", () => {
    usedTemplateNames.clear();
    saveUsedTemplatesToStorage();
    updateTemplateFolderUI();
    setStatus("Template history reset ho gayi — sabhi templates dubara available hain!");
  });

  const sizeChips = document.querySelectorAll(".asm-size-chip");
  for (let c = 0; c < sizeChips.length; c++) {
    const chip = sizeChips[c];
    chip.addEventListener("click", () => {
      for (let k = 0; k < sizeChips.length; k++) sizeChips[k].classList.remove("active");
      chip.classList.add("active");
      if (!chip.getAttribute("data-custom")) {
        const wEl = document.getElementById("inpSheetW");
        const hEl = document.getElementById("inpSheetH");
        const dEl = document.getElementById("inpSheetDpi");
        if (wEl) wEl.value = chip.getAttribute("data-w") || "36";
        if (hEl) hEl.value = chip.getAttribute("data-h") || "12";
        if (dEl) dEl.value = chip.getAttribute("data-dpi") || "200";
      } else {
        const wEl = document.getElementById("inpSheetW");
        if (wEl) wEl.focus();
      }
      updateSheetModeUI();
    });
  }

  const onDimInput = () => {
    for (let k = 0; k < sizeChips.length; k++) {
      const ch = sizeChips[k];
      if (ch.getAttribute("data-custom")) ch.classList.add("active");
      else ch.classList.remove("active");
    }
    updateSheetModeUI();
  };
  bind("inpSheetW", "input", onDimInput);
  bind("inpSheetH", "input", onDimInput);
  bind("inpSheetDpi", "input", updateSheetModeUI);

  bind("btnCreateBlankSheet", "click", () => {
    const cfg = getTargetSheetConfig();
    createAlbumSheet(cfg.wIn, cfg.hIn, cfg.dpi);
  });
  bind("btnMakeAutoSheet", "click", buildAutoSheetFromSelection);
  bind("btnAutoBuildAlbum", "click", runAutoFullAlbumBatch);
  bind("btnStopAutoAlbum", "click", requestStopAutoAlbum);
  bind("btnAutoFixPortraits", "click", autoFixPortraitOrientations);

  // Quick Tools
  bind("btnFitToFrame", "click", () => fitSelectedToFrame("fill"));
  bind("btnSwapPhotos", "click", swapSelectedPhotos);
  bind("btnBgBlur25", "click", () => convertToSheetBackground("blur"));
  bind("btnSarRemoveBg", "click", runAiCutoutRemoveBg);
  bind("btnRotateLeft", "click", () => rotateActivePhotoOrDoc(-90));
  bind("btnRotateRight", "click", () => rotateActivePhotoOrDoc(90));

  // Soft Edge & Custom Masks
  bind("btnSoftEdgeFeather", "click", () => applySoftEdgeMaskUnified("softBox"));
  bind("btnOvalSoftFeather", "click", () => applySoftEdgeMaskUnified("ovalSoft"));
  bind("btnToggleCustomMasks", "click", () => {
    const drawer = document.getElementById("secCustomMasks");
    const toggleBtn = document.getElementById("btnToggleCustomMasks");
    if (!drawer || !toggleBtn) return;
    const isOpen = drawer.style.display !== "none";
    drawer.style.display = isOpen ? "none" : "block";
    toggleBtn.textContent = isOpen ? "Custom Mask ▾" : "Custom Mask ▴";
    if (isOpen) toggleBtn.classList.remove("active");
    else toggleBtn.classList.add("active");
  });
  const maskThumbEls = document.querySelectorAll(".mask-thumb-item");
  for (let m = 0; m < maskThumbEls.length; m++) {
    const item = maskThumbEls[m];
    item.addEventListener("click", () => {
      for (let k = 0; k < maskThumbEls.length; k++) maskThumbEls[k].classList.remove("active");
      item.classList.add("active");
      const fileName = item.getAttribute("data-maskfile");
      if (fileName) applyBuiltInBrushMask(fileName, fileName.replace(/\.png$/i, ""));
    });
  }
  bind("btnCustomMaskFile", "click", pickAndApplyCustomMaskFile);

  // Photo Browser
  bind("btnPickPhotoFolder", "click", () => selectPhotoFolder(false));
  bind("btnAddMoreFolder", "click", () => selectPhotoFolder(true));
  bind("btnClearAllFolders", "click", () => {
    clearBlobUrlCache();
    galleryEntries = [];
    folderNodes = [];
    selectedGalleryItems = [];
    focusedPhotoPath = null;
    activeNodeFilter = "__ALL__";
    galleryPage = 0;
    renderFolderTreeUI();
    renderPhotoGallery();
    setStatus("Sabhi photo folders clear kar diye gaye.");
  });
  bind("btnThumbSm", "click", () => setThumbPreviewSize("sm"));
  bind("btnThumbMd", "click", () => setThumbPreviewSize("md"));
  bind("btnThumbLg", "click", () => setThumbPreviewSize("lg"));
  bind("btnExpandBrowser", "click", toggleBrowserExpand);
  bind("btnResetUsed", "click", () => {
    usedPhotoPaths.clear();
    renderPhotoGallery();
    setStatus("Used photos marks reset ho gaye.");
  });
  bind("chkHideUsed", "change", renderPhotoGallery);
  bind("btnPrevPage", "click", () => {
    if (galleryPage > 0) {
      galleryPage--;
      renderPhotoGallery();
    }
  });
  bind("btnNextPage", "click", () => {
    galleryPage++;
    renderPhotoGallery();
  });
  bind("btnPlaceMultiPhotos", "click", placeMultiplePhotosInSelectedFrames);
  bind("btnClearMultiPhotos", "click", () => {
    selectedGalleryItems = [];
    updateMultiBarUI();
    renderPhotoGallery();
    setStatus("Photo selection clear kiya gaya.");
  });
  bind("btnToggleViewMode", "click", () => {
    galleryListMode = !galleryListMode;
    galleryPage = 0;
    const btn = document.getElementById("btnToggleViewMode");
    if (btn) btn.textContent = galleryListMode ? "Thumb" : "List";
    renderPhotoGallery();
  });

  // Border & Shadow
  bind("btnPxUp", "click", () => {
    const inp = document.getElementById("numBorderSize");
    if (inp) inp.value = String(Math.min(500, (parseInt(inp.value || "12", 10) || 12) + 1));
  });
  bind("btnPxDown", "click", () => {
    const inp = document.getElementById("numBorderSize");
    if (inp) inp.value = String(Math.max(1, (parseInt(inp.value || "12", 10) || 12) - 1));
  });
  const bColorBtns = document.querySelectorAll(".b-color-btn");
  for (let b = 0; b < bColorBtns.length; b++) {
    const btn = bColorBtns[b];
    btn.addEventListener("click", () => {
      for (let k = 0; k < bColorBtns.length; k++) bColorBtns[k].classList.remove("active");
      btn.classList.add("active");
      selectedBorderColorKey = btn.getAttribute("data-bcolor") || "white";
    });
  }
  bind("btnBorderShadow", "click", () => applyBorderAndShadow(true, true));
  bind("btnBorderOnly", "click", () => applyBorderAndShadow(true, false));
  bind("btnShadowOnly", "click", () => applyBorderAndShadow(false, true));
  bind("btnClearStyle", "click", clearLayerStyle);

  // Save PSD & Set Folder
  bind("btnSetExportFolder", "click", chooseExportOutputFolder);
  bind("btnSavePsdOnly", "click", saveCurrentPsdNumberedOnly);

  // Accordion & Dual Bar Setup
  function setAccordionState(headerEl, open) {
    const targetId = headerEl.getAttribute("data-target");
    const bodyEl = document.getElementById(targetId);
    const wasOpen = bodyEl ? bodyEl.style.display !== "none" : headerEl.classList.contains("active-tab");
    if (wasOpen === open) return;

    const arrowEl = headerEl.querySelector(".acc-arrow");
    if (bodyEl) bodyEl.style.display = open ? "block" : "none";
    if (arrowEl) arrowEl.textContent = open ? "▾" : "▸";
    if (open) headerEl.classList.add("active-tab");
    else headerEl.classList.remove("active-tab");

    const parentCard = headerEl.closest(".card");
    if (parentCard) {
      const toneClasses = ["panel-tone-ocean", "panel-tone-plum", "panel-tone-slate-indigo"];
      for (let t = 0; t < toneClasses.length; t++) parentCard.classList.remove(toneClasses[t]);
      if (open) {
        const explicitTone = headerEl.getAttribute("data-tone");
        if (explicitTone) parentCard.classList.add("panel-" + explicitTone);
      }
    }
  }

  const accHeaders = document.querySelectorAll(".acc-header");
  for (let i = 0; i < accHeaders.length; i++) {
    const headerEl = accHeaders[i];
    headerEl.addEventListener("click", () => {
      const targetId = headerEl.getAttribute("data-target");
      const groupName = headerEl.getAttribute("data-group");
      const bodyEl = document.getElementById(targetId);
      const isCurrentlyOpen = bodyEl && bodyEl.style.display !== "none";

      if (!isCurrentlyOpen && groupName) {
        const peers = document.querySelectorAll(`.acc-header[data-group="${groupName}"]`);
        for (let p = 0; p < peers.length; p++) {
          if (peers[p] !== headerEl) setAccordionState(peers[p], false);
        }
      }
      setAccordionState(headerEl, !isCurrentlyOpen);
    });
  }

  restoreSavedExportFolder();
  restoreOrLoadDefaultTemplateFolder();
  updateSheetModeUI();
  uiInitialized = true;
}

entrypoints.setup({
  panels: {
    autoSheetMakerV2Panel: {
      show(node) {
        const root = document.getElementById("panelRoot");
        if (node && root && !node.contains(root)) {
          node.appendChild(root);
        }
        initUI();
      }
    }
  }
});

initUI();
