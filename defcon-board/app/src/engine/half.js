// IEEE 754 binary16 helpers and the log16 layer codec (runtime side of pipeline/common/codec.py).
//
//   value = eps * expm1(code / 65535 * log1p(vmax / eps))
//
// Tiles are uploaded as half floats, so the decoder maps every 16-bit code straight to a half-float bit
// pattern through a 65536-entry table built per tile (vmax differs per tile).

const f32 = new Float32Array(1);
const u32 = new Uint32Array(f32.buffer);

/**
 * Number -> binary16 bit pattern. The value is first rounded to binary32 (as the numpy reference does with
 * `.astype(np.float32)`), then to binary16 with round-to-nearest-even. Overflow gives infinity.
 */
export function toHalf(value) {
  f32[0] = value;
  const x = u32[0];
  const sign = (x >>> 16) & 0x8000;
  const exp = (x >>> 23) & 0xff;
  let man = x & 0x7fffff;
  if (exp === 0xff) return sign | 0x7c00 | (man ? 0x200 : 0); // inf / nan
  const e = exp - 112; // biased half exponent
  if (e >= 31) return sign | 0x7c00; // too large for a half
  if (e <= 0) {
    // subnormal half (or zero)
    if (e < -10) return sign; // below half of the smallest subnormal
    man |= 0x800000;
    const shift = 14 - e; // 14..24
    let h = man >>> shift;
    const rem = man & ((1 << shift) - 1);
    const halfway = 1 << (shift - 1);
    if (rem > halfway || (rem === halfway && (h & 1))) h++;
    return sign | h;
  }
  let h = (e << 10) | (man >>> 13);
  const rem = man & 0x1fff;
  if (rem > 0x1000 || (rem === 0x1000 && (h & 1))) h++; // a carry into the exponent is the correct result
  return sign | h;
}

/** binary16 bit pattern -> Number. */
export function fromHalf(h) {
  const s = h & 0x8000 ? -1 : 1;
  const e = (h >> 10) & 31;
  const m = h & 1023;
  if (e === 0) return s * m * 5.960464477539063e-8; // 2^-24
  if (e === 31) return m ? NaN : s * Infinity;
  return s * (1 + m / 1024) * Math.pow(2, e - 15);
}

let halfTable = null;

/** 65536-entry Float32Array: half bit pattern -> value (built once, used by GPU readbacks). */
export function halfToFloatTable() {
  if (!halfTable) {
    halfTable = new Float32Array(65536);
    for (let i = 0; i < 65536; i++) halfTable[i] = fromHalf(i);
  }
  return halfTable;
}

/** Largest finite binary16 value. */
export const HALF_MAX = 65504;

/**
 * Decode table for one tile: 16-bit log code -> half-float bit pattern of the linear value.
 * Values above HALF_MAX are clipped to it: an infinity in a tile would turn into NaN as soon as one channel of
 * its weight is zero (0 * inf) and poison the whole picture.
 */
export function buildLog16HalfLut(vmax, eps) {
  if (!(vmax >= 0) || !Number.isFinite(vmax)) throw new RangeError(`log16: bad vmax ${vmax}`);
  if (!(eps > 0) || !Number.isFinite(eps)) throw new RangeError(`log16: bad eps ${eps}`);
  const k = Math.log1p(vmax / eps);
  const lut = new Uint16Array(65536);
  for (let c = 0; c < 65536; c++) lut[c] = toHalf(Math.min(eps * Math.expm1((c / 65535) * k), HALF_MAX));
  return lut;
}

/** Linear value of one code (float64), for tests and diagnostics. */
export function decodeLog16(code, vmax, eps) {
  return eps * Math.expm1((code / 65535) * Math.log1p(vmax / eps));
}
