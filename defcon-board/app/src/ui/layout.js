// Where the settings sheet goes (docs/RUNTIME_SPEC.md section 9: "a side sheet that does not cover the board's
// centre"). The sheet never lies on the picture: it takes a strip of the window and the picture is fitted
// into the rest, so the whole board stays visible while its settings are changed. The strip is the one that
// leaves the board larger: at the side on wide windows, at the bottom on tall ones. Pure functions.

/** Width of the side sheet in em of the interface font, and its largest share of the window width. */
export const SIDE_EM = 24;
export const SIDE_MAX_SHARE = 0.86;
/** Height of the bottom sheet as a share of the window height, and its largest height in em. */
export const BOTTOM_SHARE = 0.56;
export const BOTTOM_MAX_EM = 34;
/** Width / height of the board's safe rectangle when no plate is known yet. */
export const DEFAULT_SAFE_ASPECT = 1.58;

/**
 * @param {object} o
 * @param {number} o.width       window width, CSS px
 * @param {number} o.height      window height, CSS px
 * @param {number} [o.em]        size of the interface font, CSS px
 * @param {number} [o.safeAspect] width / height of the rectangle that must stay visible
 * @returns {{mode: "side"|"bottom", size: number, boardHeight: number}} size: width (side) or height (bottom)
 *          of the sheet in CSS px; boardHeight: height the safe rectangle gets beside the sheet
 */
export function sheetPlacement(o) {
  const width = Math.max(1, Number(o.width) || 1);
  const height = Math.max(1, Number(o.height) || 1);
  const em = o.em > 0 ? o.em : 14;
  const aspect = o.safeAspect > 0 ? o.safeAspect : DEFAULT_SAFE_ASPECT;
  const side = Math.round(Math.min(SIDE_EM * em, SIDE_MAX_SHARE * width));
  const bottom = Math.round(Math.min(BOTTOM_SHARE * height, BOTTOM_MAX_EM * em));
  const besideSide = Math.min((width - side) / aspect, height);
  const aboveBottom = Math.min(width / aspect, height - bottom);
  return besideSide >= aboveBottom
    ? { mode: "side", size: side, boardHeight: Math.max(0, besideSide) }
    : { mode: "bottom", size: bottom, boardHeight: Math.max(0, aboveBottom) };
}

/** Width / height of a manifest's safe rectangle, or the default when there is none. */
export function safeAspectOf(manifest) {
  const r = manifest && manifest.safe_rect;
  if (Array.isArray(r) && r.length === 4 && r[2] > 0 && r[3] > 0) return r[2] / r[3];
  if (manifest && manifest.width > 0 && manifest.height > 0) return manifest.width / manifest.height;
  return DEFAULT_SAFE_ASPECT;
}
