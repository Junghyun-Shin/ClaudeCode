// GLSL ES 3.00 shaders of the WebGL2 backend: the same passes and arithmetic as shaders-wgsl.js.
//
// Conventions: framebuffer pixel (x, y) of an offscreen target is plate pixel (x, y) with y = 0 at the top
// row (nothing is flipped between tiles, targets and readbacks). Only the pass that draws to the canvas
// converts from GL's bottom-up window coordinates. All tile and accumulation reads are texelFetch.

import { BATCH } from "./plan.js";
import { GLARE_MAX_KERNELS, GLARE_MAX_RADIUS } from "./display-params.js";

const range = (n) => Array.from({ length: n }, (_, i) => i);

const HEAD = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
`;

/** Rectangle in target pixels as a 4-vertex triangle strip (no vertex buffers). */
export const RECT_VS = `${HEAD}
uniform vec4 uRect;   // x, y, w, h in target pixels
uniform vec2 uTsize;  // target width, height
void main() {
  vec2 c = vec2(float(gl_VertexID & 1), float((gl_VertexID >> 1) & 1));
  vec2 p = uRect.xy + c * uRect.zw;
  gl_Position = vec4(p / uTsize * 2.0 - 1.0, 0.0, 1.0);
}`;

/** One triangle covering the whole target. */
export const FULL_VS = `${HEAD}
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

export const BATCH_FS = `${HEAD}
uniform vec4 uRect;
uniform vec4 uW[${BATCH}];        // rgb weight, a != 0 when the tile contributes
uniform sampler2D uT[${BATCH}];
out vec4 o;
void main() {
  ivec2 c = ivec2(floor(gl_FragCoord.xy)) - ivec2(uRect.xy);
  vec3 s = vec3(0.0);
${range(BATCH)
  .map((i) => `  if (uW[${i}].w != 0.0) s += uW[${i}].xyz * texelFetch(uT[${i}], c, 0).xyz;`)
  .join("\n")}
  o = vec4(s, 0.0);
}`;

export const STRETCH_FS = `${HEAD}
uniform vec4 uRect;
uniform vec2 uSrc;    // source width, height
uniform vec3 uWeight;
uniform sampler2D uT;
out vec4 o;
void main() {
  vec2 q = floor(gl_FragCoord.xy) - uRect.xy;
  vec2 c = (q + 0.5) * (uSrc / uRect.zw) - 0.5;
  vec2 i0 = floor(c);
  vec2 f = c - i0;
  ivec2 mx = ivec2(uSrc) - 1;
  ivec2 a = clamp(ivec2(i0), ivec2(0), mx);
  ivec2 b = clamp(ivec2(i0) + 1, ivec2(0), mx);
  vec3 top = mix(texelFetch(uT, ivec2(a.x, a.y), 0).xyz, texelFetch(uT, ivec2(b.x, a.y), 0).xyz, f.x);
  vec3 bot = mix(texelFetch(uT, ivec2(a.x, b.y), 0).xyz, texelFetch(uT, ivec2(b.x, b.y), 0).xyz, f.x);
  o = vec4(uWeight * mix(top, bot, f.y), 0.0);
}`;

export const DOWN_FS = `${HEAD}
uniform ivec4 uP;     // source pad, destination pad, flag: the source is the accumulation (clamp to [0, 65504])
uniform sampler2D uSrc;
out vec4 o;
vec3 tap(ivec2 q) {
  vec3 v = texelFetch(uSrc, q, 0).xyz;
  return uP.z != 0 ? clamp(v, vec3(0.0), vec3(65504.0)) : v;
}
void main() {
  ivec2 i = ivec2(floor(gl_FragCoord.xy)) - ivec2(uP.y);
  ivec2 mx = textureSize(uSrc, 0) - 1;
  float wt[4] = float[4](0.125, 0.375, 0.375, 0.125);
  vec3 s = vec3(0.0);
  for (int b = 0; b < 4; b++) {
    vec3 row = vec3(0.0);
    for (int a = 0; a < 4; a++) {
      row += wt[a] * tap(clamp(2 * i + ivec2(a - 1, b - 1) + ivec2(uP.x), ivec2(0), mx));
    }
    s += wt[b] * row;
  }
  o = vec4(s, 1.0);
}`;

export const BLUR_FS = `${HEAD}
uniform ivec4 uDir;   // dx, dy, radius, flag: the source is the accumulation (clamp to [0, 65504])
uniform float uWt[${GLARE_MAX_RADIUS + 1}];
uniform sampler2D uSrc;
out vec4 o;
vec3 tap(ivec2 q) {
  vec3 v = texelFetch(uSrc, q, 0).xyz;
  return uDir.w != 0 ? clamp(v, vec3(0.0), vec3(65504.0)) : v;
}
void main() {
  ivec2 p = ivec2(floor(gl_FragCoord.xy));
  ivec2 d = uDir.xy;
  ivec2 mx = textureSize(uSrc, 0) - 1;
  vec3 s = uWt[0] * tap(p);
  for (int k = 1; k <= ${GLARE_MAX_RADIUS}; k++) {
    if (k > uDir.z) break;
    s += uWt[k] * (tap(clamp(p + d * k, ivec2(0), mx)) + tap(clamp(p - d * k, ivec2(0), mx)));
  }
  o = vec4(s, 1.0);
}`;

// uU: the 19 vec4 of packDisplayUniforms(): rows of M (0..2), inset (3..5), outset (6..8), luma (9),
// tone (10: exposure, pivot, contrast, shoulder), misc (11: peak, direct weight, stage), glare gain (12),
// mode (13), scale (14), size (15..18: width, height, pad).
export const DISPLAY_FS = `${HEAD}
// Values beyond this are treated as this (keeps an overflowed accumulation, e.g. inf in a 16-bit target, from
// turning into NaN in the matrix and tone curve; far outside anything the transform distinguishes).
const float HUGE = 1e30;
uniform vec4 uU[19];
uniform sampler2D uAcc;
${range(GLARE_MAX_KERNELS)
  .map((i) => `uniform sampler2D uG${i};`)
  .join("\n")}
out vec4 o;
vec3 bspline(sampler2D t, vec2 c, vec2 size) {
  vec2 i = floor(c);
  vec2 f = c - i;
  vec2 f2 = f * f;
  vec2 f3 = f2 * f;
  vec2 w0 = (1.0 - 3.0 * f + 3.0 * f2 - f3) / 6.0;
  vec2 w1 = (3.0 * f3 - 6.0 * f2 + 4.0) / 6.0;
  vec2 w2 = (-3.0 * f3 + 3.0 * f2 + 3.0 * f + 1.0) / 6.0;
  vec2 w3 = f3 / 6.0;
  vec2 ga = w0 + w1;
  vec2 gb = w2 + w3;
  vec2 pa = (i - 0.5 + w1 / ga) / size;
  vec2 pb = (i + 1.5 + w3 / gb) / size;
  vec3 r0 = ga.x * textureLod(t, vec2(pa.x, pa.y), 0.0).xyz + gb.x * textureLod(t, vec2(pb.x, pa.y), 0.0).xyz;
  vec3 r1 = ga.x * textureLod(t, vec2(pa.x, pb.y), 0.0).xyz + gb.x * textureLod(t, vec2(pb.x, pb.y), 0.0).xyz;
  return ga.y * r0 + gb.y * r1;
}
vec3 glareTap(sampler2D t, int k, vec2 px) {
  if (uU[13][k] == 1.0) return texelFetch(t, ivec2(px), 0).xyz;
  vec2 c = (px + 0.5) * uU[14][k] - 0.5 + uU[15 + k].z;
  return bspline(t, c, uU[15 + k].xy);
}
void main() {
  vec2 px = floor(gl_FragCoord.xy);
  vec3 x = clamp(texelFetch(uAcc, ivec2(px), 0).xyz, vec3(0.0), vec3(HUGE)) * uU[11].y;
${range(GLARE_MAX_KERNELS)
  .map((i) => `  if (uU[13][${i}] != 0.0) x += uU[12][${i}] * glareTap(uG${i}, ${i}, px);`)
  .join("\n")}
  x = clamp(x * uU[10].x, vec3(0.0), vec3(HUGE));
  if (uU[11].z == 1.0) { o = vec4(x, 1.0); return; }
  vec3 d = vec3(dot(uU[0].xyz, x), dot(uU[1].xyz, x), dot(uU[2].xyz, x));
  float y = dot(d, uU[9].xyz);
  float mn = min(d.x, min(d.y, d.z));
  float t = 1.0;
  if (mn < 0.0) t = clamp(y / max(y - mn, 1e-20), 0.0, 1.0);
  d = vec3(y) + (d - vec3(y)) * t;
  vec3 v = max(vec3(dot(uU[3].xyz, d), dot(uU[4].xyz, d), dot(uU[5].xyz, d)), vec3(0.0));
  float pivot = uU[10].y;
  float contrast = uU[10].z;
  float shoulder = uU[10].w;
  float peak = uU[11].x;
  if (contrast != 1.0) v = pivot * pow(v / pivot, vec3(contrast));
  // r is capped so that an overflowing value ends at the peak (r / (1 + r) = 1) instead of inf / inf
  if (shoulder == 2.0) {
    vec3 r = min((v / peak) * (v / peak), vec3(HUGE));
    v = peak * sqrt(r / (1.0 + r));
  } else {
    vec3 r = min(pow(v / peak, vec3(shoulder)), vec3(HUGE));
    v = peak * pow(r / (1.0 + r), vec3(1.0 / shoulder));
  }
  o = vec4(clamp(vec3(dot(uU[6].xyz, v), dot(uU[7].xyz, v), dot(uU[8].xyz, v)), vec3(0.0), vec3(peak)), 1.0);
}`;

export const EDGE_FS = `${HEAD}
uniform vec3 uP;      // plate width, height, band thickness
uniform sampler2D uDl;
out vec4 o;
void main() {
  int side = int(gl_FragCoord.x);
  int W = int(uP.x);
  int H = int(uP.y);
  int T = int(uP.z);
  int along = side >= 2 ? W : H;
  int na = min(along, 256);
  int nt = min(T, 16);
  vec3 s = vec3(0.0);
  for (int a = 0; a < na; a++) {
    int ia = ((2 * a + 1) * along) / (2 * na);
    for (int b = 0; b < nt; b++) {
      int it = ((2 * b + 1) * T) / (2 * nt);
      ivec2 q = ivec2(it, ia);
      if (side == 1) q = ivec2(W - 1 - it, ia);
      if (side == 2) q = ivec2(ia, it);
      if (side == 3) q = ivec2(ia, H - 1 - it);
      s += texelFetch(uDl, q, 0).xyz;
    }
  }
  o = vec4(s / float(na * nt), 1.0);
}`;

// uP: view (scale, ox, oy, radius), plate (w, h, filter mode), enc (dither LSB, max encoded), strip rect
// (canvas px). See packPresentUniforms() and presentFilter() in backend-common.js.
export const PRESENT_FS = `${HEAD}
uniform vec4 uP[4];
uniform float uCanvasH;
uniform sampler2D uDl;
uniform sampler2D uEdge;
uniform sampler2D uNoise;
out vec4 o;
vec3 oetf(vec3 x) {
  vec3 a = abs(x);
  vec3 lo = 12.92 * a;
  vec3 hi = 1.055 * pow(a, vec3(1.0 / 2.4)) - 0.055;
  return sign(x) * mix(hi, lo, vec3(lessThanEqual(a, vec3(0.0031308))));
}
float kernel(float d, float r, float mode) {
  if (mode == 1.0) {
    if (d < 1.0) return ((7.0 * d - 12.0) * d * d + 16.0 / 3.0) / 6.0;
    if (d < 2.0) return (((-7.0 / 3.0) * d + 12.0) * d - 20.0) * d / 6.0 + 32.0 / 18.0;
    return 0.0;
  }
  return max(0.0, 1.0 - d / r);
}
vec3 stripColor(vec2 q) {
  float steps[8] = float[8](0.5, 1.0, 1.5, 2.0, 3.0, 4.0, 6.0, 8.0);
  float cell = q.x * 7.0;
  int i = clamp(int(floor(cell)), 0, 6);
  float lx = cell - float(i);
  if (lx < 0.06 || lx > 0.94) return vec3(0.0);
  if (abs(lx - 0.5) < 0.2 && abs(q.y - 0.5) < 0.25) return vec3(steps[i]);
  return vec3(steps[i + 1]);
}
void main() {
  vec2 pos = vec2(gl_FragCoord.x, uCanvasH - gl_FragCoord.y);   // canvas pixel centre, y down
  vec2 plate = uP[1].xy;
  vec2 p = (pos - uP[0].yz) / uP[0].x;
  vec3 col = vec3(0.0);
  if (p.x < 0.0 || p.y < 0.0 || p.x >= plate.x || p.y >= plate.y) {
    int side = 0;
    float best = -p.x;
    if (p.x - plate.x > best) { best = p.x - plate.x; side = 1; }
    if (-p.y > best) { best = -p.y; side = 2; }
    if (p.y - plate.y > best) { side = 3; }
    col = texelFetch(uEdge, ivec2(side, 0), 0).xyz;
  } else {
    float r = uP[0].w;
    float mode = uP[1].z;
    vec2 c = p - 0.5;
    ivec2 k0 = ivec2(floor(c - r)) + 1;
    int n = int(ceil(2.0 * r));
    ivec2 mx = ivec2(plate) - 1;
    vec3 s = vec3(0.0);
    float ws = 0.0;
    for (int j = 0; j < n; j++) {
      int ky = k0.y + j;
      float wy = kernel(abs(float(ky) - c.y), r, mode);
      if (wy == 0.0) continue;
      int cy = clamp(ky, 0, mx.y);
      for (int i = 0; i < n; i++) {
        int kx = k0.x + i;
        float wx = kernel(abs(float(kx) - c.x), r, mode);
        if (wx == 0.0) continue;
        s += (wx * wy) * texelFetch(uDl, ivec2(clamp(kx, 0, mx.x), cy), 0).xyz;
        ws += wx * wy;
      }
    }
    col = max(s / ws, vec3(0.0));
  }
  if (uP[3].z > 0.0) {
    vec2 q = (pos - uP[3].xy) / uP[3].zw;
    if (q.x >= 0.0 && q.y >= 0.0 && q.x < 1.0 && q.y < 1.0) col = stripColor(q);
  }
  vec3 e = min(oetf(col), vec3(uP[2].y));
  ivec2 ip = ivec2(pos);
  vec3 nz = vec3(
    texelFetch(uNoise, ip & 63, 0).x,
    texelFetch(uNoise, (ip + ivec2(23, 41)) & 63, 0).x,
    texelFetch(uNoise, (ip + ivec2(47, 13)) & 63, 0).x);
  e += (nz * (255.0 / 256.0) + (0.5 / 256.0) - 0.5) * uP[2].x;
  o = vec4(e, 1.0);
}`;

/** Constant colour, for the float render target self-test. */
export const CONST_FS = `${HEAD}
uniform vec4 uColor;
out vec4 o;
void main() { o = uColor; }`;
