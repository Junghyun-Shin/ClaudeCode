// Viewport fit (RUNTIME_SPEC section 6) and coordinate conversion. Pure functions.
//
// A view maps plate pixels to canvas (device) pixels:  canvas = offset + plate * scale.
// Plate coordinates are continuous: pixel (i, j) covers [i, i+1) x [j, j+1).

/**
 * @param {{width: number, height: number, safe: number[]}} plate safe = [x, y, w, h] in plate pixels
 * @param {number} cw canvas width in device pixels
 * @param {number} ch canvas height in device pixels
 * @param {"safe"|"native"} [mode] "safe": the safe rect is fully visible and centred, as large as possible.
 *        "native": one plate pixel per device pixel, plate centred on whole pixels (inspection and tests).
 * @returns {{scale: number, ox: number, oy: number}}
 */
export function fitView(plate, cw, ch, mode = "safe") {
  if (mode === "native") {
    return { scale: 1, ox: Math.round((cw - plate.width) / 2), oy: Math.round((ch - plate.height) / 2) };
  }
  const [sx, sy, sw, sh] = plate.safe;
  const scale = Math.min(cw / sw, ch / sh);
  return {
    scale,
    ox: cw / 2 - (sx + sw / 2) * scale,
    oy: ch / 2 - (sy + sh / 2) * scale,
  };
}

export function plateToCanvas(view, px, py) {
  return [view.ox + px * view.scale, view.oy + py * view.scale];
}

export function canvasToPlate(view, cx, cy) {
  return [(cx - view.ox) / view.scale, (cy - view.oy) / view.scale];
}

/**
 * Which sides of the canvas the plate does not reach (those are filled with the edge band colour).
 * @returns {{left: boolean, right: boolean, top: boolean, bottom: boolean, any: boolean}}
 */
export function uncovered(view, plate, cw, ch) {
  const eps = 1e-6;
  const left = view.ox > eps;
  const top = view.oy > eps;
  const right = view.ox + plate.width * view.scale < cw - eps;
  const bottom = view.oy + plate.height * view.scale < ch - eps;
  return { left, right, top, bottom, any: left || right || top || bottom };
}

/** Thickness in plate pixels of the edge band whose mean colour fills uncovered canvas areas. */
export function edgeBandThickness(plateWidth, plateHeight) {
  return Math.max(2, Math.round(Math.min(plateWidth, plateHeight) * 0.02));
}
