// Pieces shared by the WebGPU and WebGL2 backends.
//
// Backend contract (what index.js relies on):
//
//   kind                         "webgpu" | "webgl2"
//   adapterInfo, limits          for diagnostics
//   accumFormat                  "rgba32float" | "rgba16float"   accumulation target
//   dlFormat                     "rgba32float" | "rgba16float"   display-linear target
//   canvasConfig                 { format, colorSpace, hdr, toneMapping } as accepted by the canvas
//   lost                         true between a device / context loss and restore()
//   onLost(info), onRestorable(), onError(info)   callbacks set by the engine
//   configureCanvas({ hdr, colorSpace }) -> canvasConfig
//   createPlate({ width, height, tiles }) -> plate handle; its accValid / dlValid flags tell whether the
//                                                accumulation / display-linear targets hold a result
//   prepare(plate) -> Promise                 create the plate's render targets now; rejects with BackendError("oom")
//   uploadTile(plate, index, halfRgba) -> Promise   rejects with BackendError("oom")
//   destroyPlate(plate)
//   render({ plate, weights?, display?, view? }) -> boolean     weights: accumulate; display: develop; view: present
//   readAccumulation(plate) / readDisplayLinear(plate) -> Promise<Float32Array> RGB, rows top to bottom
//   gpuBytes() -> number
//   restore() -> Promise         after a loss; plates must be created again by the engine
//   simulateLoss()               tests
//   destroy()

import { GLARE_MAX_KERNELS } from "./display-params.js";

export class BackendError extends Error {
  /** @param {"unavailable"|"oom"|"lost"|"internal"} code */
  constructor(code, message) {
    super(message);
    this.name = "BackendError";
    this.code = code;
  }
}

export const BYTES_PER_PIXEL = {
  rgba32float: 16,
  rgba16float: 8,
  rgba8unorm: 4,
  bgra8unorm: 4,
  r8unorm: 1,
};

/**
 * Order in which the draws of one accumulation are added to the target.
 *
 * Every additive blend rounds the running sum to the target's precision (2^-11 relative for a 16-bit float
 * target). A term that is added while the running sum is still small costs almost nothing; every term added
 * after the dominant one costs a full rounding step. So the term that dominates at most pixels has to come
 * last. Which one that is cannot be known per pixel, but the plate format gives a good rule:
 *
 *   1. stretched tiles (low-resolution far fields: small values everywhere), smallest upper bound first;
 *   2. 1:1 tiles by covered area, smallest first: cropped near tiles hold a bright feature and its tail,
 *      full-plate tiles hold the room light that dominates wherever no lamp is. Equal areas: smallest upper
 *      bound first.
 *
 * The upper bound of a draw is the sum over its tiles of the largest weight channel times the tile's vmax.
 * On the development plate this takes the 16-bit target from up to five full rounding steps per pixel to one
 * or two; a 32-bit target does not need it and is not harmed by it.
 *
 * @param {{ops: Array<{item: object, group: object|null}>, tiles: Array<{vmax: number}>}} plate
 * @param {Float32Array} weights r, g, b, active per tile
 * @returns {Array} the active ops in drawing order (ties keep manifest order)
 */
export function orderOps(plate, weights) {
  const bound = (t) => {
    if (weights[4 * t + 3] === 0) return 0;
    const w = Math.max(Math.abs(weights[4 * t]), Math.abs(weights[4 * t + 1]), Math.abs(weights[4 * t + 2]));
    const vmax = plate.tiles[t].vmax;
    return w * (vmax > 0 ? vmax : 1);
  };
  const out = [];
  for (const op of plate.ops) {
    const it = op.item;
    if (!it.active) continue;
    let m = 0;
    if (op.group) {
      for (const member of op.group.members) if (member.active) for (const t of member.tiles) m += bound(t);
    } else if (it.type === "batch") {
      for (const t of it.tiles) m += bound(t);
    } else {
      m = bound(it.tile);
    }
    op.bound = m;
    op.area = it.type === "stretch" ? 0 : it.rect[2] * it.rect[3];
    out.push(op);
  }
  // Array.prototype.sort is stable: equal keys keep their manifest order.
  return out.sort((a, b) => a.area - b.area || a.bound - b.bound);
}

/** Largest tent-filter radius (plate pixels) the present pass evaluates; beyond this it subsamples. */
export const MAX_FILTER_RADIUS = 16;

/** Above this magnification the present pass interpolates with a bicubic instead of a bilinear kernel. */
export const BICUBIC_ABOVE_SCALE = 1.5;

/**
 * Reconstruction filter of the viewport resampling for a view scale (canvas pixels per plate pixel), in plate
 * pixels (spec section 5: plain bilinear only between 0.75 and 1.5):
 *
 *   scale <= 1     tent of radius 1 / scale: area-weighted minification without aliasing; exact texels at 1:1
 *   1 .. 1.5       tent of radius 1: bilinear
 *   above 1.5      Mitchell-Netravali bicubic (B = C = 1/3), radius 2
 *
 * @returns {{radius: number, mode: 0|1}} mode 0 tent, 1 bicubic
 */
export function presentFilter(scale) {
  if (scale > BICUBIC_ABOVE_SCALE) return { radius: 2, mode: 1 };
  return { radius: Math.min(MAX_FILTER_RADIUS, Math.max(1, 1 / scale)), mode: 0 };
}

/** Present uniforms (4 vec4, same layout in WGSL and GLSL). */
export function packPresentUniforms(plate, view, encoding) {
  const f = presentFilter(view.scale);
  const strip = view.strip || { x: 0, y: 0, w: 0, h: 0 };
  return new Float32Array([
    view.scale, view.ox, view.oy, f.radius,
    plate.width, plate.height, f.mode, 0,
    encoding.ditherLsb, encoding.maxEncoded, 0, 0,
    strip.x, strip.y, strip.w, strip.h,
  ]);
}

/**
 * Display uniforms in the layout of the WGSL struct (19 vec4); the WebGL2 backend reads the same array.
 * @param {object} state makeDisplayState() result
 * @param {Array<{mode: number, width: number, height: number, pad: number, level: number, gain: number}>} kernels
 */
export function packDisplayUniforms(state, kernels) {
  const f = new Float32Array(19 * 4);
  const row = (o, m, r) => {
    f[o] = m[3 * r];
    f[o + 1] = m[3 * r + 1];
    f[o + 2] = m[3 * r + 2];
  };
  for (let r = 0; r < 3; r++) {
    row(r * 4, state.matrix, r);
    row(12 + r * 4, state.inset, r);
    row(24 + r * 4, state.outset, r);
  }
  f.set(state.luma, 36);
  f[40] = state.exposure;
  f[41] = state.pivot;
  f[42] = state.contrast;
  f[43] = state.shoulder;
  f[44] = state.peak;
  f[45] = state.glare.direct;
  f[46] = state.stage;
  for (let k = 0; k < GLARE_MAX_KERNELS; k++) {
    const g = kernels[k];
    if (!g) continue;
    f[48 + k] = g.gain;
    f[52 + k] = g.mode;
    f[56 + k] = 1 / 2 ** g.level;
    f[60 + 4 * k] = g.width;
    f[61 + 4 * k] = g.height;
    f[62 + 4 * k] = g.pad;
  }
  return f;
}

export const DISPLAY_UNIFORM_FLOATS = 19 * 4;

/** RGBA float rows (possibly padded) -> tight RGB Float32Array. */
export function rgbaToRgb(src, width, height, rowStride) {
  const out = new Float32Array(width * height * 3);
  for (let y = 0, o = 0; y < height; y++) {
    let i = y * rowStride;
    for (let x = 0; x < width; x++, i += 4, o += 3) {
      out[o] = src[i];
      out[o + 1] = src[i + 1];
      out[o + 2] = src[i + 2];
    }
  }
  return out;
}

/** RGBA half-float rows (possibly padded) -> tight RGB Float32Array, using a 65536-entry decode table. */
export function halfRgbaToRgb(src, width, height, rowStride, table) {
  const out = new Float32Array(width * height * 3);
  for (let y = 0, o = 0; y < height; y++) {
    let i = y * rowStride;
    for (let x = 0; x < width; x++, i += 4, o += 3) {
      out[o] = table[src[i]];
      out[o + 1] = table[src[i + 1]];
      out[o + 2] = table[src[i + 2]];
    }
  }
  return out;
}
