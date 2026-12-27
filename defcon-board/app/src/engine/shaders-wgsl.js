// WGSL shaders of the WebGPU backend. The WebGL2 backend (shaders-glsl.js) implements the same passes with
// the same arithmetic; keep the two files in step.
//
// Conventions: render targets and textures use pixel (x, y) with y = 0 at the top row of the plate.
// All tile and accumulation reads are textureLoad (exact texel fetches), never filtered samples.

import { BATCH } from "./plan.js";
import { GLARE_MAX_KERNELS } from "./display-params.js";

const range = (n) => Array.from({ length: n }, (_, i) => i);

// Rectangle given in target pixels, drawn as a 4-vertex triangle strip.
const RECT_VS = /* wgsl */ `
@vertex fn vs(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4f {
  let c = vec2f(f32(vi & 1u), f32((vi >> 1u) & 1u));
  let p = u.rect.xy + c * u.rect.zw;
  return vec4f(p.x / u.tsize.x * 2.0 - 1.0, 1.0 - p.y / u.tsize.y * 2.0, 0.0, 1.0);
}`;

// One triangle that covers the whole target.
const FULL_VS = /* wgsl */ `
@vertex fn vs(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((vi << 1u) & 2u), f32(vi & 2u));
  return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
}`;

/** Accumulation batch: sum of up to BATCH tiles (1:1 texel fetch) times their RGB weights. */
export const BATCH_WGSL = /* wgsl */ `
struct U {
  rect: vec4f,                 // x, y, w, h in target pixels
  tsize: vec4f,                // target width, height
  w: array<vec4f, ${BATCH}>,   // rgb weight, a != 0 when the tile contributes
};
@group(0) @binding(0) var<uniform> u: U;
${range(BATCH)
  .map((i) => `@group(0) @binding(${i + 1}) var t${i}: texture_2d<f32>;`)
  .join("\n")}
${RECT_VS}
@fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let c = vec2i(floor(pos.xy)) - vec2i(u.rect.xy);
  var s = vec3f(0.0);
${range(BATCH)
  .map((i) => `  if (u.w[${i}].w != 0.0) { s += u.w[${i}].xyz * textureLoad(t${i}, c, 0).xyz; }`)
  .join("\n")}
  return vec4f(s, 0.0);
}`;

/**
 * Stretch a texture over a rect with exact bilinear interpolation (spec section 3): plate pixel centre
 * (px + 0.5) samples the source at u = (px + 0.5 - x) * tw / w, texel centres at half-integers, clamp to edge.
 */
export const STRETCH_WGSL = /* wgsl */ `
struct U {
  rect: vec4f,    // x, y, w, h in target pixels
  tsize: vec4f,   // target width, height
  src: vec4f,     // source width, height
  w: vec4f,       // rgb weight
};
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var t: texture_2d<f32>;
${RECT_VS}
@fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let q = floor(pos.xy) - u.rect.xy;
  let c = (q + 0.5) * (u.src.xy / u.rect.zw) - 0.5;
  let i0 = floor(c);
  let f = c - i0;
  let mx = vec2i(u.src.xy) - 1;
  let a = clamp(vec2i(i0), vec2i(0), mx);
  let b = clamp(vec2i(i0) + 1, vec2i(0), mx);
  let top = mix(textureLoad(t, vec2i(a.x, a.y), 0).xyz, textureLoad(t, vec2i(b.x, a.y), 0).xyz, f.x);
  let bot = mix(textureLoad(t, vec2i(a.x, b.y), 0).xyz, textureLoad(t, vec2i(b.x, b.y), 0).xyz, f.x);
  return vec4f(u.w.xyz * mix(top, bot, f.y), 0.0);
}`;

/** Glare pyramid: binomial [1 3 3 1]/8 downsample by two, with the border bookkeeping of display-params.js. */
export const DOWN_WGSL = /* wgsl */ `
struct U { p: vec4i };   // source pad, destination pad, flag: the source is the accumulation (clamp to [0, HALF_MAX])
const HALF_MAX = 65504.0;
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var src: texture_2d<f32>;
${FULL_VS}
fn tap(q: vec2i) -> vec3f {
  let v = textureLoad(src, q, 0).xyz;
  if (u.p.z != 0) { return clamp(v, vec3f(0.0), vec3f(HALF_MAX)); }
  return v;
}
@fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let i = vec2i(floor(pos.xy)) - vec2i(u.p.y);
  let mx = vec2i(textureDimensions(src)) - 1;
  var wt = array<f32, 4>(0.125, 0.375, 0.375, 0.125);
  var s = vec3f(0.0);
  for (var b = 0; b < 4; b++) {
    var row = vec3f(0.0);
    for (var a = 0; a < 4; a++) {
      row += wt[a] * tap(clamp(2 * i + vec2i(a - 1, b - 1) + vec2i(u.p.x), vec2i(0), mx));
    }
    s += wt[b] * row;
  }
  return vec4f(s, 1.0);
}`;

/** Separable Gaussian with explicit taps (weights from display-params.js), clamp to edge. */
export const BLUR_WGSL = /* wgsl */ `
struct U {
  dir: vec4i,              // dx, dy, radius, flag: the source is the accumulation (clamp to [0, HALF_MAX])
  w: array<vec4f, 4>,      // one-sided weights w[0..radius]
};
const HALF_MAX = 65504.0;
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var src: texture_2d<f32>;
${FULL_VS}
fn tap(q: vec2i) -> vec3f {
  let v = textureLoad(src, q, 0).xyz;
  if (u.dir.w != 0) { return clamp(v, vec3f(0.0), vec3f(HALF_MAX)); }
  return v;
}
@fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let p = vec2i(floor(pos.xy));
  let d = u.dir.xy;
  let mx = vec2i(textureDimensions(src)) - 1;
  var s = u.w[0][0] * tap(p);
  for (var k = 1; k <= u.dir.z; k++) {
    let wk = u.w[k >> 2][k & 3];
    s += wk * (tap(clamp(p + d * k, vec2i(0), mx)) + tap(clamp(p - d * k, vec2i(0), mx)));
  }
  return vec4f(s, 1.0);
}`;

/** Display transform: exact port of pipeline/common/display.py, output display-linear in [0, peak]. */
export const DISPLAY_WGSL = /* wgsl */ `
struct U {
  m0: vec4f, m1: vec4f, m2: vec4f,     // display primaries from Rec.2020 (rows)
  i0: vec4f, i1: vec4f, i2: vec4f,     // inset (rows)
  o0: vec4f, o1: vec4f, o2: vec4f,     // outset (rows)
  luma: vec4f,
  tone: vec4f,                         // exposure, pivot, contrast, shoulder
  misc: vec4f,                         // peak, direct weight (1 - sum of glare gains), stage
  gain: vec4f,                         // glare gain per kernel
  mode: vec4f,                         // per kernel: 0 off, 1 full resolution, 2 pyramid level
  scale: vec4f,                        // per kernel: 1 / 2^level
  size: array<vec4f, ${GLARE_MAX_KERNELS}>,   // per kernel: texture width, height, border pad
};
// Values beyond this are treated as this (keeps an overflowed accumulation, e.g. inf in a 16-bit target, from
// turning into NaN in the matrix and tone curve; far outside anything the transform distinguishes).
const HUGE = 1e30;
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var acc: texture_2d<f32>;
${range(GLARE_MAX_KERNELS)
  .map((i) => `@group(0) @binding(${i + 2}) var g${i}: texture_2d<f32>;`)
  .join("\n")}
@group(0) @binding(${GLARE_MAX_KERNELS + 2}) var samp: sampler;
${FULL_VS}
// Cubic B-spline interpolation with four bilinear samples. c: position in (padded) texel index space.
fn bspline(t: texture_2d<f32>, c: vec2f, size: vec2f) -> vec3f {
  let i = floor(c);
  let f = c - i;
  let f2 = f * f;
  let f3 = f2 * f;
  let w0 = (1.0 - 3.0 * f + 3.0 * f2 - f3) / 6.0;
  let w1 = (3.0 * f3 - 6.0 * f2 + 4.0) / 6.0;
  let w2 = (-3.0 * f3 + 3.0 * f2 + 3.0 * f + 1.0) / 6.0;
  let w3 = f3 / 6.0;
  let ga = w0 + w1;
  let gb = w2 + w3;
  let pa = (i - 0.5 + w1 / ga) / size;
  let pb = (i + 1.5 + w3 / gb) / size;
  let r0 = ga.x * textureSampleLevel(t, samp, vec2f(pa.x, pa.y), 0.0).xyz + gb.x * textureSampleLevel(t, samp, vec2f(pb.x, pa.y), 0.0).xyz;
  let r1 = ga.x * textureSampleLevel(t, samp, vec2f(pa.x, pb.y), 0.0).xyz + gb.x * textureSampleLevel(t, samp, vec2f(pb.x, pb.y), 0.0).xyz;
  return ga.y * r0 + gb.y * r1;
}
fn glareTap(t: texture_2d<f32>, k: i32, px: vec2f) -> vec3f {
  if (u.mode[k] == 1.0) { return textureLoad(t, vec2i(px), 0).xyz; }
  let c = (px + 0.5) * u.scale[k] - 0.5 + u.size[k].z;
  return bspline(t, c, u.size[k].xy);
}
@fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let px = floor(pos.xy);
  // x = max(0, exposure * accumulation); the glare pyramid holds max(0, accumulation), exposure applies to both
  var x = clamp(textureLoad(acc, vec2i(px), 0).xyz, vec3f(0.0), vec3f(HUGE)) * u.misc.y;
${range(GLARE_MAX_KERNELS)
  .map((i) => `  if (u.mode[${i}] != 0.0) { x += u.gain[${i}] * glareTap(g${i}, ${i}, px); }`)
  .join("\n")}
  x = clamp(x * u.tone.x, vec3f(0.0), vec3f(HUGE));
  if (u.misc.z == 1.0) { return vec4f(x, 1.0); }
  var d = vec3f(dot(u.m0.xyz, x), dot(u.m1.xyz, x), dot(u.m2.xyz, x));
  // gamut compress: luminance-preserving desaturation until min(d) >= 0
  let y = dot(d, u.luma.xyz);
  let mn = min(d.x, min(d.y, d.z));
  var t = 1.0;
  if (mn < 0.0) { t = clamp(y / max(y - mn, 1e-20), 0.0, 1.0); }
  d = vec3f(y) + (d - vec3f(y)) * t;
  var v = max(vec3f(dot(u.i0.xyz, d), dot(u.i1.xyz, d), dot(u.i2.xyz, d)), vec3f(0.0));
  let pivot = u.tone.y;
  let contrast = u.tone.z;
  let shoulder = u.tone.w;
  let peak = u.misc.x;
  if (contrast != 1.0) { v = pivot * pow(v / pivot, vec3f(contrast)); }
  // r is capped so that an overflowing value ends at the peak (r / (1 + r) = 1) instead of inf / inf
  if (shoulder == 2.0) {
    let r = min((v / peak) * (v / peak), vec3f(HUGE));
    v = peak * sqrt(r / (1.0 + r));
  } else {
    let r = min(pow(v / peak, vec3f(shoulder)), vec3f(HUGE));
    v = peak * pow(r / (1.0 + r), vec3f(1.0 / shoulder));
  }
  let o = clamp(vec3f(dot(u.o0.xyz, v), dot(u.o1.xyz, v), dot(u.o2.xyz, v)), vec3f(0.0), vec3f(peak));
  return vec4f(o, 1.0);
}`;

/**
 * Mean display-linear colour of the four plate edge bands, written to a 4 x 1 target
 * (x = 0 left, 1 right, 2 top, 3 bottom). Up to 256 x 16 samples per band.
 */
export const EDGE_WGSL = /* wgsl */ `
struct U { p: vec4f };   // plate width, height, band thickness
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var dl: texture_2d<f32>;
${FULL_VS}
@fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let side = i32(pos.x);
  let W = i32(u.p.x);
  let H = i32(u.p.y);
  let T = i32(u.p.z);
  var along = H;
  if (side >= 2) { along = W; }
  let na = min(along, 256);
  let nt = min(T, 16);
  var s = vec3f(0.0);
  for (var a = 0; a < na; a++) {
    let ia = ((2 * a + 1) * along) / (2 * na);
    for (var b = 0; b < nt; b++) {
      let it = ((2 * b + 1) * T) / (2 * nt);
      var q = vec2i(it, ia);
      if (side == 1) { q = vec2i(W - 1 - it, ia); }
      if (side == 2) { q = vec2i(ia, it); }
      if (side == 3) { q = vec2i(ia, H - 1 - it); }
      s += textureLoad(dl, q, 0).xyz;
    }
  }
  return vec4f(s / f32(na * nt), 1.0);
}`;

/**
 * Presentation: viewport resampling of the display-linear image (filter chosen by presentFilter() in
 * backend-common.js: area-weighted tent when minifying, exact at 1:1, bilinear up to 1.5x, Mitchell-Netravali
 * bicubic above), edge fill, optional HDR test strip, sRGB encoding (extended above 1 for HDR canvases) and
 * dither before 8-bit quantisation.
 */
export const PRESENT_WGSL = /* wgsl */ `
struct U {
  view: vec4f,    // scale, offset x, offset y, filter radius
  plate: vec4f,   // plate width, height, filter mode (0 tent, 1 bicubic)
  enc: vec4f,     // dither amplitude (one output LSB, 0 for float canvases), maximum encoded value
  strip: vec4f,   // HDR test strip rect in canvas pixels (w = 0: off)
};
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var dl: texture_2d<f32>;
@group(0) @binding(2) var edge: texture_2d<f32>;
@group(0) @binding(3) var noise: texture_2d<f32>;
${FULL_VS}
fn oetf(x: vec3f) -> vec3f {
  let a = abs(x);
  let lo = 12.92 * a;
  let hi = 1.055 * pow(a, vec3f(1.0 / 2.4)) - 0.055;
  return sign(x) * select(hi, lo, a <= vec3f(0.0031308));
}
// Filter weight at distance d (plate pixels): tent of radius r, or Mitchell-Netravali (B = C = 1/3).
fn kernel(d: f32, r: f32, mode: f32) -> f32 {
  if (mode == 1.0) {
    if (d < 1.0) { return ((7.0 * d - 12.0) * d * d + 16.0 / 3.0) / 6.0; }
    if (d < 2.0) { return (((-7.0 / 3.0) * d + 12.0) * d - 20.0) * d / 6.0 + 32.0 / 18.0; }
    return 0.0;
  }
  return max(0.0, 1.0 - d / r);
}
fn stripColor(q: vec2f) -> vec3f {
  var steps = array<f32, 8>(0.5, 1.0, 1.5, 2.0, 3.0, 4.0, 6.0, 8.0);
  let cell = q.x * 7.0;
  let i = clamp(i32(floor(cell)), 0, 6);
  let lx = cell - f32(i);
  if (lx < 0.06 || lx > 0.94) { return vec3f(0.0); }
  // each patch shows its own level with an inset square at the previous level
  if (abs(lx - 0.5) < 0.2 && abs(q.y - 0.5) < 0.25) { return vec3f(steps[i]); }
  return vec3f(steps[i + 1]);
}
@fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let p = (pos.xy - u.view.yz) / u.view.x;
  var col = vec3f(0.0);
  if (p.x < 0.0 || p.y < 0.0 || p.x >= u.plate.x || p.y >= u.plate.y) {
    // outside the plate: mean colour of the nearest edge band
    var side = 0;
    var best = -p.x;
    if (p.x - u.plate.x > best) { best = p.x - u.plate.x; side = 1; }
    if (-p.y > best) { best = -p.y; side = 2; }
    if (p.y - u.plate.y > best) { side = 3; }
    col = textureLoad(edge, vec2i(side, 0), 0).xyz;
  } else {
    let r = u.view.w;
    let mode = u.plate.z;
    let c = p - 0.5;
    let k0 = vec2i(floor(c - r)) + 1;
    let n = i32(ceil(2.0 * r));
    let mx = vec2i(u.plate.xy) - 1;
    var s = vec3f(0.0);
    var ws = 0.0;
    for (var j = 0; j < n; j++) {
      let ky = k0.y + j;
      let wy = kernel(abs(f32(ky) - c.y), r, mode);
      if (wy == 0.0) { continue; }
      let cy = clamp(ky, 0, mx.y);
      for (var i = 0; i < n; i++) {
        let kx = k0.x + i;
        let wx = kernel(abs(f32(kx) - c.x), r, mode);
        if (wx == 0.0) { continue; }
        s += (wx * wy) * textureLoad(dl, vec2i(clamp(kx, 0, mx.x), cy), 0).xyz;
        ws += wx * wy;
      }
    }
    col = max(s / ws, vec3f(0.0));
  }
  if (u.strip.z > 0.0) {
    let q = (pos.xy - u.strip.xy) / u.strip.zw;
    if (q.x >= 0.0 && q.y >= 0.0 && q.x < 1.0 && q.y < 1.0) { col = stripColor(q); }
  }
  var e = min(oetf(col), vec3f(u.enc.y));
  let ip = vec2i(pos.xy);
  let nz = vec3f(
    textureLoad(noise, ip & vec2i(63), 0).x,
    textureLoad(noise, (ip + vec2i(23, 41)) & vec2i(63), 0).x,
    textureLoad(noise, (ip + vec2i(47, 13)) & vec2i(63), 0).x);
  // noise holds (k + 0.5) / 256 after unorm conversion offset below: uniform in (-0.5, 0.5) LSB
  e += (nz * (255.0 / 256.0) + (0.5 / 256.0) - 0.5) * u.enc.x;
  return vec4f(e, 1.0);
}`;
