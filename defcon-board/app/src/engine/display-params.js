// Display transform parameters: an exact port of pipeline/common/display.py (same order, same constants),
// plus the plan for the GPU glare pyramid. Pure functions; both backends take their uniforms from here and
// the Node tests check this file against the Python reference.
//
//   x = max(0, exposure * accumulation)                      linear Rec.2020
//   x = glare(x)                                             optional; energy conserving
//   d = M_display_from_2020 * x                              display = "srgb" or "p3"
//   d = gamut_compress(d)                                    luminance-preserving desaturation until min >= 0
//   v = inset * d
//   v = pivot * (v / pivot) ^ contrast
//   v = peak * ((v/peak)^p / (1 + (v/peak)^p)) ^ (1/p)       p = shoulder
//   o = clamp(outset * v, 0, peak)

// Row-major 3x3 matrices, copied digit for digit from display.py.
export const M_2020_TO_SRGB = [
  1.6604910021084345, -0.5876411387885495, -0.07284986331988474,
  -0.12455047452159074, 1.1328998971259603, -0.008349422604369515,
  -0.01815076335490526, -0.10057889800800739, 1.11872966136291,
];
export const M_2020_TO_P3 = [
  1.3435782526, -0.2821796705, -0.0613985822,
  -0.0652974528, 1.0757879158, -0.0104904631,
  0.0028217873, -0.0195984945, 1.0167767073,
];
export const LUMA = {
  srgb: [0.2126729, 0.7151522, 0.072175],
  p3: [0.2289746, 0.6917385, 0.0792869],
};
export const M_DISPLAY = { srgb: M_2020_TO_SRGB, p3: M_2020_TO_P3 };

export const DISPLAY_DEFAULTS = Object.freeze({
  exposure: 1.0,
  contrast: 1.0,
  pivot: 0.18,
  shoulder: 2.0,
  inset: [
    [0.86, 0.09, 0.05],
    [0.11, 0.8, 0.09],
    [0.035, 0.085, 0.88],
  ],
  outset: null, // null -> inverse of a weaker inset, see makeOutset()
  outset_strength: 1.0,
  glare: [], // [[sigma_px_at_1920, gain], ...]; sum of gains < 1
});

const IDENTITY = [1, 0, 0, 0, 1, 0, 0, 0, 1];

function flat3x3(m, what) {
  if (Array.isArray(m) && m.length === 3 && m.every((r) => Array.isArray(r) && r.length === 3)) {
    m = [...m[0], ...m[1], ...m[2]];
  }
  if (!(Array.isArray(m) || ArrayBuffer.isView(m)) || m.length !== 9) throw new TypeError(`${what}: expected a 3x3 matrix`);
  const out = Array.from(m, Number);
  if (!out.every(Number.isFinite)) throw new TypeError(`${what}: matrix has non-finite entries`);
  return out;
}

/** Inverse of a row-major 3x3 matrix. */
export function invert3x3(m) {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h;
  const B = -(d * i - f * g);
  const C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) throw new RangeError("matrix is singular");
  return [
    A / det, (c * h - b * i) / det, (b * f - c * e) / det,
    B / det, (a * i - c * g) / det, (c * d - a * f) / det,
    C / det, (b * g - a * h) / det, (a * e - b * d) / det,
  ];
}

/** Outset = inverse of lerp(identity, inset, strength): restores part of the saturation (display.make_outset). */
export function makeOutset(inset, strength) {
  const m = flat3x3(inset, "inset");
  return invert3x3(m.map((v, k) => (1 - strength) * IDENTITY[k] + strength * v));
}

const finite = (v, what) => {
  const n = Number(v);
  if (!Number.isFinite(n)) throw new TypeError(`display: ${what} must be a finite number`);
  return n;
};

/**
 * display.resolve(): defaults <- manifest.display <- overrides. Matrices come back flat (row-major, 9 numbers).
 * @returns {{exposure: number, contrast: number, pivot: number, shoulder: number, inset: number[],
 *            outset: number[], glare: Array<[number, number]>}}
 */
export function resolveDisplay(base, overrides) {
  const p = { ...DISPLAY_DEFAULTS, ...(base || {}), ...(overrides || {}) };
  const inset = flat3x3(p.inset, "inset");
  const strength = finite(p.outset_strength, "outset_strength");
  const outset = p.outset === null || p.outset === undefined ? makeOutset(inset, strength) : flat3x3(p.outset, "outset");
  const glare = [];
  if (Array.isArray(p.glare)) {
    for (const k of p.glare) {
      if (!Array.isArray(k) || k.length < 2) throw new TypeError("display: glare kernels are [sigma, gain] pairs");
      glare.push([finite(k[0], "glare sigma"), finite(k[1], "glare gain")]);
    }
  }
  const exposure = finite(p.exposure, "exposure");
  const contrast = finite(p.contrast, "contrast");
  const pivot = finite(p.pivot, "pivot");
  const shoulder = finite(p.shoulder, "shoulder");
  if (!(pivot > 0)) throw new RangeError("display: pivot must be positive");
  if (!(shoulder > 0)) throw new RangeError("display: shoulder must be positive");
  if (!(contrast > 0)) throw new RangeError("display: contrast must be positive");
  if (!(exposure >= 0)) throw new RangeError("display: exposure must not be negative");
  return { exposure, contrast, pivot, shoulder, inset, outset, glare };
}

// ---------------------------------------------------------------------------------------------------------
// Glare plan
//
// Reference: out = x * (1 - sum(gain)) + sum(gain_i * gaussian(x, sigma_i)), a true Gaussian truncated at
// 4 sigma with edge replication (scipy gaussian_filter, mode="nearest").
//
// GPU: for sigma below 2 * GLARE_SPLIT plate pixels the kernel runs at full resolution with exactly the
// reference taps. Wider kernels use a pyramid: L binomial [1 3 3 1]/8 downsamples, a small Gaussian at level
// L, and a cubic B-spline upsample back to plate resolution. The three stages add their variances, so the
// Gaussian at level L gets the remainder:
//
//   sigma_L^2 = sigma^2 / 4^L - (1 - 4^-L) / 4 - 1/3        (level-L pixels)
//
// Every pyramid level is stored with a 2-texel border on each side that holds what the edge-replicated
// plate would produce there; clamping at the border of a level is then exact, which reproduces the
// reference's edge behaviour.

export const GLARE_SPLIT = 1.5;
export const GLARE_MAX_KERNELS = 4;
export const GLARE_MAX_RADIUS = 12;
export const GLARE_PAD = 2;
const GLARE_MAX_LEVEL = 8;

/** Normalized one-sided weights w[0..R] of a sampled Gaussian truncated like scipy (R = int(4 sigma + 0.5)). */
export function gaussianWeights(sigma, maxRadius = GLARE_MAX_RADIUS) {
  const radius = Math.min(maxRadius, Math.floor(4 * sigma + 0.5));
  const w = new Array(radius + 1);
  let sum = 0;
  for (let k = 0; k <= radius; k++) {
    w[k] = Math.exp((-0.5 * k * k) / (sigma * sigma));
    sum += k ? 2 * w[k] : w[k];
  }
  return { radius, weights: w.map((v) => v / sum) };
}

/**
 * Plan the GPU glare for one plate.
 * @param {Array<[number, number]>} kernels [[sigma_px_at_1920, gain], ...] (already resolved)
 * @param {number} plateWidth, plateHeight
 * @returns {{
 *   direct: number,                      weight of the unblurred image, 1 - sum(gain)
 *   kernels: Array<{sigma: number, gain: number, level: number, radius: number, weights: number[],
 *                   width: number, height: number, pad: number}>,
 *   levels: Array<{level: number, width: number, height: number, pad: number}>,   pyramid levels 1..max
 *   dropped: number,                     kernels beyond GLARE_MAX_KERNELS (their gain stays in `direct`)
 *   signature: string
 * }}
 */
export function planGlare(kernels, plateWidth, plateHeight) {
  const out = [];
  let direct = 1;
  let dropped = 0;
  let maxLevel = 0;
  const levelSize = (l) => ({
    width: Math.ceil(plateWidth / 2 ** l) + (l ? 2 * GLARE_PAD : 0),
    height: Math.ceil(plateHeight / 2 ** l) + (l ? 2 * GLARE_PAD : 0),
  });
  for (const [sigma1920, gain] of kernels || []) {
    if (!(gain !== 0)) continue;
    const sigma = (sigma1920 * plateWidth) / 1920;
    if (!(sigma > 1e-3)) continue; // a zero-width Gaussian is the identity: it stays in the direct term
    if (out.length >= GLARE_MAX_KERNELS) {
      dropped++;
      continue;
    }
    let level = Math.max(0, Math.floor(Math.log2(sigma / GLARE_SPLIT)));
    level = Math.min(level, GLARE_MAX_LEVEL);
    // Keep at least a few texels at the chosen level.
    while (level > 0 && Math.min(plateWidth, plateHeight) / 2 ** level < 4) level--;
    let sigmaL = sigma;
    if (level > 0) {
      const v = (sigma * sigma) / 4 ** level - (1 - 4 ** -level) / 4 - 1 / 3;
      sigmaL = Math.sqrt(Math.max(v, 0.25));
    }
    const { radius, weights } = gaussianWeights(sigmaL);
    const size = levelSize(level);
    out.push({ sigma, gain, level, sigmaLevel: sigmaL, radius, weights, width: size.width, height: size.height, pad: level ? GLARE_PAD : 0 });
    direct -= gain;
    if (level > maxLevel) maxLevel = level;
  }
  const levels = [];
  for (let l = 1; l <= maxLevel; l++) levels.push({ level: l, ...levelSize(l), pad: GLARE_PAD });
  const signature = out.map((k) => `${k.level}:${k.radius}:${k.sigmaLevel.toFixed(6)}:${k.gain}`).join("|") + `@${plateWidth}x${plateHeight}`;
  return { direct, kernels: out, levels, dropped, signature };
}

// ---------------------------------------------------------------------------------------------------------
// Display state shared by both backends

/**
 * Everything the display pass needs, as plain numbers.
 * @param {object} params result of resolveDisplay()
 * @param {object} o
 * @param {"srgb"|"p3"} o.display display primaries
 * @param {number} o.peak 1 for SDR, headroom for HDR
 * @param {boolean} o.glare glare enabled
 * @param {number} o.plateWidth, o.plateHeight
 */
export function makeDisplayState(params, o) {
  const display = o.display === "p3" ? "p3" : "srgb";
  const peak = Number(o.peak);
  if (!(peak > 0) || !Number.isFinite(peak)) throw new RangeError("display: peak must be positive");
  const glare = planGlare(o.glare ? params.glare : [], o.plateWidth, o.plateHeight);
  return {
    display,
    peak,
    exposure: params.exposure,
    contrast: params.contrast,
    pivot: params.pivot,
    shoulder: params.shoulder,
    matrix: M_DISPLAY[display],
    luma: LUMA[display],
    inset: params.inset,
    outset: params.outset,
    glare,
    stage: o.stage === "glare" ? 1 : 0, // diagnostics: 1 outputs x after glare instead of the display result
  };
}

// ---------------------------------------------------------------------------------------------------------
// CPU reference (float64), used by tests and by nothing in the render path.

export function srgbOetf(x) {
  const a = Math.abs(x);
  const e = a <= 0.0031308 ? 12.92 * a : 1.055 * Math.pow(a, 1 / 2.4) - 0.055;
  return x < 0 ? -e : e;
}

/**
 * display.display_transform without glare, for one pixel buffer.
 * @param {ArrayLike<number>} rgb linear Rec.2020 triples
 * @param {object} params resolveDisplay() result
 * @returns {Float64Array} display-linear triples in [0, peak]
 */
export function displayTransformCpu(rgb, params, display = "srgb", peak = 1) {
  const M = M_DISPLAY[display];
  const L = LUMA[display];
  const I = params.inset;
  const O = params.outset;
  const { exposure, pivot, contrast, shoulder } = params;
  const n = rgb.length;
  const out = new Float64Array(n);
  for (let k = 0; k < n; k += 3) {
    const x0 = Math.max(rgb[k] * exposure, 0);
    const x1 = Math.max(rgb[k + 1] * exposure, 0);
    const x2 = Math.max(rgb[k + 2] * exposure, 0);
    let d0 = M[0] * x0 + M[1] * x1 + M[2] * x2;
    let d1 = M[3] * x0 + M[4] * x1 + M[5] * x2;
    let d2 = M[6] * x0 + M[7] * x1 + M[8] * x2;
    const y = d0 * L[0] + d1 * L[1] + d2 * L[2];
    const mn = Math.min(d0, d1, d2);
    let t = mn < 0 ? y / Math.max(y - mn, 1e-20) : 1;
    t = Math.min(Math.max(t, 0), 1);
    d0 = y + (d0 - y) * t;
    d1 = y + (d1 - y) * t;
    d2 = y + (d2 - y) * t;
    const v = [I[0] * d0 + I[1] * d1 + I[2] * d2, I[3] * d0 + I[4] * d1 + I[5] * d2, I[6] * d0 + I[7] * d1 + I[8] * d2];
    for (let c = 0; c < 3; c++) {
      let s = Math.max(v[c], 0);
      s = pivot * Math.pow(s / pivot, contrast);
      const r = Math.pow(s / peak, shoulder);
      v[c] = peak * Math.pow(r / (1 + r), 1 / shoulder);
    }
    for (let c = 0; c < 3; c++) {
      const o = O[3 * c] * v[0] + O[3 * c + 1] * v[1] + O[3 * c + 2] * v[2];
      out[k + c] = Math.min(Math.max(o, 0), peak);
    }
  }
  return out;
}
