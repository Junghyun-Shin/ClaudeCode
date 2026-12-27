// Reference for what the engine presents: viewport fit (RUNTIME_SPEC section 6), viewport resampling of the
// display-linear image, edge fill and sRGB encoding, written out plainly in float64. The tests compare the
// canvas with this; it shares no code with the engine.

/** Viewport fit: the safe rect is fully visible, centred and as large as possible. */
export function fitViewRef(plate, cw, ch) {
  const [sx, sy, sw, sh] = plate.safe;
  const scale = Math.min(cw / sw, ch / sh);
  return { scale, ox: cw / 2 - (sx + sw / 2) * scale, oy: ch / 2 - (sy + sh / 2) * scale };
}

/** 1:1 view used by the tests: plate centred on whole pixels. */
export function nativeViewRef(plate, cw, ch) {
  return { scale: 1, ox: Math.round((cw - plate.width) / 2), oy: Math.round((ch - plate.height) / 2) };
}

/**
 * Reconstruction filter by scale, as documented in the engine README: a tent of radius 1 / scale plate
 * pixels when minifying (at most 16), plain bilinear from 1 to 1.5, Mitchell-Netravali above.
 */
export function filterFor(scale) {
  if (scale > 1.5) return { kind: "mitchell", radius: 2 };
  return { kind: "tent", radius: Math.min(16, Math.max(1, 1 / scale)) };
}

function weight(kind, d, r) {
  if (kind === "mitchell") {
    const B = 1 / 3;
    const C = 1 / 3;
    if (d < 1) return ((12 - 9 * B - 6 * C) * d * d * d + (-18 + 12 * B + 6 * C) * d * d + (6 - 2 * B)) / 6;
    if (d < 2) return ((-B - 6 * C) * d * d * d + (6 * B + 30 * C) * d * d + (-12 * B - 48 * C) * d + (8 * B + 24 * C)) / 6;
    return 0;
  }
  return Math.max(0, 1 - d / r);
}

/** Thickness of the edge bands in plate pixels (engine README: 2 % of the shorter side, at least 2). */
export function edgeBand(W, H) {
  return Math.max(2, Math.round(Math.min(W, H) * 0.02));
}

/** Mean display-linear colour of the left, right, top and bottom edge band. */
export function edgeMeans(dl, W, H) {
  const T = edgeBand(W, H);
  const mean = (x0, y0, x1, y1) => {
    const s = [0, 0, 0];
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const i = (y * W + x) * 3;
        s[0] += dl[i];
        s[1] += dl[i + 1];
        s[2] += dl[i + 2];
      }
    }
    const n = (x1 - x0) * (y1 - y0);
    return s.map((v) => v / n);
  };
  return [mean(0, 0, T, H), mean(W - T, 0, W, H), mean(0, 0, W, T), mean(0, H - T, W, H)];
}

/**
 * The display-linear image a canvas of cw x ch pixels shows for a view.
 * @param {Float32Array} dl plate-resolution display-linear RGB
 * @returns {{data: Float64Array, outside: Uint8Array}} RGB per canvas pixel; outside[i] = 1 + side (left,
 *          right, top, bottom) where the pixel lies beyond the plate, else 0
 */
export function presentRef(dl, W, H, view, cw, ch) {
  const out = new Float64Array(cw * ch * 3);
  const outside = new Uint8Array(cw * ch);
  const edges = edgeMeans(dl, W, H);
  const f = filterFor(view.scale);
  const r = f.radius;
  // separable weights per column and row
  const taps = (n, origin, size) => {
    const list = new Array(n);
    for (let i = 0; i < n; i++) {
      const p = (i + 0.5 - origin) / view.scale;
      if (p < 0 || p >= size) {
        list[i] = null;
        continue;
      }
      const c = p - 0.5;
      const idx = [];
      const wts = [];
      let sum = 0;
      for (let k = Math.floor(c - r) + 1; k < c + r; k++) {
        const w = weight(f.kind, Math.abs(k - c), r);
        if (w === 0) continue;
        idx.push(Math.min(size - 1, Math.max(0, k)));
        wts.push(w);
        sum += w;
      }
      list[i] = { idx, wts: wts.map((w) => w / sum), p };
    }
    return list;
  };
  const cols = taps(cw, view.ox, W);
  const rows = taps(ch, view.oy, H);
  for (let j = 0; j < ch; j++) {
    const py = (j + 0.5 - view.oy) / view.scale;
    for (let i = 0; i < cw; i++) {
      const o = (j * cw + i) * 3;
      const tx = cols[i];
      const ty = rows[j];
      if (!tx || !ty) {
        // nearest edge: the side the point overshoots most (plate pixels)
        const px = (i + 0.5 - view.ox) / view.scale;
        let side = 0;
        let best = -px;
        if (px - W > best) {
          best = px - W;
          side = 1;
        }
        if (-py > best) {
          best = -py;
          side = 2;
        }
        if (py - H > best) side = 3;
        out[o] = edges[side][0];
        out[o + 1] = edges[side][1];
        out[o + 2] = edges[side][2];
        outside[j * cw + i] = 1 + side;
        continue;
      }
      let a = 0;
      let b = 0;
      let c = 0;
      for (let n = 0; n < ty.idx.length; n++) {
        const row = ty.idx[n] * W;
        const wy = ty.wts[n];
        for (let m = 0; m < tx.idx.length; m++) {
          const q = (row + tx.idx[m]) * 3;
          const w = wy * tx.wts[m];
          a += w * dl[q];
          b += w * dl[q + 1];
          c += w * dl[q + 2];
        }
      }
      out[o] = Math.max(0, a);
      out[o + 1] = Math.max(0, b);
      out[o + 2] = Math.max(0, c);
    }
  }
  return { data: out, outside };
}

/** sRGB transfer function, extended above 1 (sign-preserving power law). */
export function oetf(x) {
  const a = Math.abs(x);
  const e = a <= 0.0031308 ? 12.92 * a : 1.055 * Math.pow(a, 1 / 2.4) - 0.055;
  return x < 0 ? -e : e;
}

/** Display-linear -> 8-bit codes without dither (round to nearest). */
export function encode8(lin) {
  const out = new Uint8Array(lin.length);
  for (let i = 0; i < lin.length; i++) out[i] = Math.min(255, Math.max(0, Math.round(oetf(lin[i]) * 255)));
  return out;
}

/** Display-linear -> encoded float values (HDR canvases: no clamp at 1). */
export function encodeFloat(lin) {
  const out = new Float32Array(lin.length);
  for (let i = 0; i < lin.length; i++) out[i] = oetf(lin[i]);
  return out;
}

/** Box-filter (exact area average) reduction by an integer factor: the alias-free reference for minification. */
export function boxDown(dl, W, H, k) {
  const w = Math.floor(W / k);
  const h = Math.floor(H / k);
  const out = new Float64Array(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const s = [0, 0, 0];
      for (let b = 0; b < k; b++) {
        for (let a = 0; a < k; a++) {
          const i = ((y * k + b) * W + x * k + a) * 3;
          s[0] += dl[i];
          s[1] += dl[i + 1];
          s[2] += dl[i + 2];
        }
      }
      const o = (y * w + x) * 3;
      out[o] = s[0] / (k * k);
      out[o + 1] = s[1] / (k * k);
      out[o + 2] = s[2] / (k * k);
    }
  }
  return { width: w, height: h, data: out };
}

/** Inverse of oetf(): encoded sRGB value -> linear. */
export function eotf(e) {
  const a = Math.abs(e);
  const l = a <= 0.04045 ? a / 12.92 : Math.pow((a + 0.055) / 1.055, 2.4);
  return e < 0 ? -l : l;
}

// Linear Display P3 (D65) -> linear sRGB.
const P3_TO_SRGB = [1.2249401762805598, -0.22494017628055996, 0, -0.042056954709688163, 1.0420569547096881, 0, -0.019637554590334432, -0.078636045550631889, 1.0982736001409663];

/**
 * What an sRGB screen shows for 8-bit Display P3 codes when the browser colour-manages the canvas: decode,
 * convert the primaries, clip to the sRGB gamut, encode.
 * @param {Uint8Array} codes RGB8 in Display P3
 * @returns {Uint8Array} RGB8 in sRGB
 */
export function p3CodesToSrgb8(codes) {
  const lut = new Float64Array(256);
  for (let i = 0; i < 256; i++) lut[i] = eotf(i / 255);
  const out = new Uint8Array(codes.length);
  const M = P3_TO_SRGB;
  for (let i = 0; i < codes.length; i += 3) {
    const r = lut[codes[i]];
    const g = lut[codes[i + 1]];
    const b = lut[codes[i + 2]];
    for (let k = 0; k < 3; k++) {
      const v = M[3 * k] * r + M[3 * k + 1] * g + M[3 * k + 2] * b;
      out[i + k] = Math.round(oetf(Math.min(1, Math.max(0, v))) * 255);
    }
  }
  return out;
}
