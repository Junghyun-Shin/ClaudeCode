// PNG decoder for emitter-basis tiles: colour type 2 (RGB), bit depth 16, non-interlaced.
//
// Tiles never pass through a browser image decoder (<img>, createImageBitmap, 2D canvas): those reduce the data
// to 8 bits and may colour-manage it. This module parses the chunks, inflates the concatenated IDAT stream,
// reverses the row filters and reads the big-endian 16-bit codes. It runs unchanged in Web Workers, on the
// main thread (fallback) and under Node (tests).

import { inflateZlibSync, InflateError } from "./inflate.js";

export class PngError extends Error {
  constructor(message) {
    super(message);
    this.name = "PngError";
    this.code = "png";
  }
}

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const T_IHDR = 0x49484452;
const T_IDAT = 0x49444154;
const T_IEND = 0x49454e44;
const MAX_DIMENSION = 16384;

/**
 * Parse the chunk structure.
 * @param {Uint8Array} bytes whole PNG file
 * @returns {{width: number, height: number, idat: Uint8Array}} idat is the concatenated zlib stream
 */
export function parsePng16(bytes) {
  if (!(bytes instanceof Uint8Array)) bytes = new Uint8Array(bytes);
  const n = bytes.length;
  if (n < 8 + 25) throw new PngError("file too short to be a PNG");
  for (let i = 0; i < 8; i++) if (bytes[i] !== SIGNATURE[i]) throw new PngError("bad PNG signature");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 8;
  let width = 0;
  let height = 0;
  let sawHeader = false;
  let sawEnd = false;
  const parts = [];
  let total = 0;
  while (pos + 12 <= n) {
    const len = view.getUint32(pos);
    const type = view.getUint32(pos + 4);
    const dataStart = pos + 8;
    if (len > n - dataStart - 4) throw new PngError("chunk runs past the end of the file (truncated download?)");
    if (!sawHeader && type !== T_IHDR) throw new PngError("first chunk is not IHDR");
    if (type === T_IHDR) {
      if (sawHeader) throw new PngError("duplicate IHDR");
      if (len !== 13) throw new PngError("bad IHDR length");
      width = view.getUint32(dataStart);
      height = view.getUint32(dataStart + 4);
      const depth = bytes[dataStart + 8];
      const ctype = bytes[dataStart + 9];
      const compression = bytes[dataStart + 10];
      const filter = bytes[dataStart + 11];
      const interlace = bytes[dataStart + 12];
      if (depth !== 16 || ctype !== 2) {
        throw new PngError(`expected a 16-bit RGB PNG, got bit depth ${depth}, colour type ${ctype}`);
      }
      if (compression !== 0 || filter !== 0) throw new PngError("unknown PNG compression or filter method");
      if (interlace !== 0) throw new PngError("interlaced PNG is not supported");
      if (width < 1 || height < 1 || width > MAX_DIMENSION || height > MAX_DIMENSION) {
        throw new PngError(`unreasonable PNG size ${width} x ${height}`);
      }
      sawHeader = true;
    } else if (type === T_IDAT) {
      if (len) {
        parts.push(bytes.subarray(dataStart, dataStart + len));
        total += len;
      }
    } else if (type === T_IEND) {
      sawEnd = true;
      break;
    }
    pos = dataStart + len + 4; // data + CRC (the code checksum from the manifest verifies the content)
  }
  if (!sawHeader) throw new PngError("missing IHDR");
  if (!sawEnd) throw new PngError("missing IEND (truncated download?)");
  if (!total) throw new PngError("no IDAT data");
  let idat;
  if (parts.length === 1) {
    idat = parts[0];
  } else {
    idat = new Uint8Array(total);
    let o = 0;
    for (const p of parts) {
      idat.set(p, o);
      o += p.length;
    }
  }
  return { width, height, idat };
}

/** True when the native zlib decoder is available in this realm. */
export function hasDecompressionStream() {
  return typeof DecompressionStream === "function";
}

async function inflateNative(data, expectedSize) {
  const ds = new DecompressionStream("deflate"); // "deflate" is the zlib wrapper, which is what IDAT holds
  const writer = ds.writable.getWriter();
  // Errors surface on the readable side; keep the writer promises from becoming unhandled rejections.
  writer.write(data).catch(() => {});
  writer.close().catch(() => {});
  const reader = ds.readable.getReader();
  const out = new Uint8Array(expectedSize);
  let off = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (off + value.length > expectedSize) {
      reader.cancel().catch(() => {});
      throw new PngError("inflated data is larger than the image");
    }
    out.set(value, off);
    off += value.length;
  }
  if (off !== expectedSize) throw new PngError(`inflated ${off} bytes, expected ${expectedSize}`);
  return out;
}

/**
 * Inflate the IDAT stream to exactly `expectedSize` bytes.
 * @param {Uint8Array} data
 * @param {number} expectedSize
 * @param {{forceFallback?: boolean}} [options] forceFallback uses the JavaScript decoder (tests)
 */
export async function inflateIdat(data, expectedSize, options = {}) {
  if (!options.forceFallback && hasDecompressionStream()) {
    try {
      return await inflateNative(data, expectedSize);
    } catch (err) {
      if (err instanceof PngError) throw err;
      throw new PngError(`inflate failed: ${err && err.message ? err.message : err}`);
    }
  }
  try {
    return inflateZlibSync(data, expectedSize);
  } catch (err) {
    if (err instanceof InflateError) throw new PngError(`inflate failed: ${err.message}`);
    throw err;
  }
}

/**
 * Reverse the PNG row filters in place (6 bytes per pixel).
 * @param {Uint8Array} raw height * (1 + width * 6) bytes: filter byte + filtered row, repeated
 * @returns {Uint8Array} view of the first height * width * 6 bytes of `raw`: the unfiltered rows
 */
export function unfilterRgb16(raw, width, height) {
  const bpp = 6;
  const stride = width * bpp;
  if (raw.length !== height * (stride + 1)) throw new PngError("unexpected inflated size");
  let src = 0;
  let dst = 0;
  for (let y = 0; y < height; y++) {
    const f = raw[src++];
    const up = dst - stride;
    switch (f) {
      case 0:
        raw.copyWithin(dst, src, src + stride);
        break;
      case 1: {
        for (let x = 0; x < bpp; x++) raw[dst + x] = raw[src + x];
        for (let x = bpp; x < stride; x++) raw[dst + x] = raw[src + x] + raw[dst + x - bpp];
        break;
      }
      case 2: {
        if (y === 0) raw.copyWithin(dst, src, src + stride);
        else for (let x = 0; x < stride; x++) raw[dst + x] = raw[src + x] + raw[up + x];
        break;
      }
      case 3: {
        if (y === 0) {
          for (let x = 0; x < bpp; x++) raw[dst + x] = raw[src + x];
          for (let x = bpp; x < stride; x++) raw[dst + x] = raw[src + x] + (raw[dst + x - bpp] >> 1);
        } else {
          for (let x = 0; x < bpp; x++) raw[dst + x] = raw[src + x] + (raw[up + x] >> 1);
          for (let x = bpp; x < stride; x++) {
            raw[dst + x] = raw[src + x] + ((raw[dst + x - bpp] + raw[up + x]) >> 1);
          }
        }
        break;
      }
      case 4: {
        if (y === 0) {
          // b = c = 0: the Paeth predictor is a
          for (let x = 0; x < bpp; x++) raw[dst + x] = raw[src + x];
          for (let x = bpp; x < stride; x++) raw[dst + x] = raw[src + x] + raw[dst + x - bpp];
        } else {
          // a = c = 0 for the first pixel: the predictor is b
          for (let x = 0; x < bpp; x++) raw[dst + x] = raw[src + x] + raw[up + x];
          for (let x = bpp; x < stride; x++) {
            const a = raw[dst + x - bpp];
            const b = raw[up + x];
            const c = raw[up + x - bpp];
            const pa = b > c ? b - c : c - b; // |p - a|, p = a + b - c
            const pb = a > c ? a - c : c - a; // |p - b|
            let pc = a + b - c - c; // |p - c|
            if (pc < 0) pc = -pc;
            raw[dst + x] = raw[src + x] + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
          }
        }
        break;
      }
      default:
        throw new PngError(`unknown row filter ${f} in row ${y}`);
    }
    src += stride;
    dst += stride;
  }
  return raw.subarray(0, stride * height);
}

/**
 * Decode a tile PNG to its 16-bit codes.
 * @param {Uint8Array|ArrayBuffer} bytes
 * @returns {Promise<{width: number, height: number, rgb: Uint8Array}>} rgb: big-endian 16-bit RGB triples
 */
export async function decodePng16Bytes(bytes, options = {}) {
  const { width, height, idat } = parsePng16(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
  const raw = await inflateIdat(idat, height * (width * 6 + 1), options);
  return { width, height, rgb: unfilterRgb16(raw, width, height) };
}

/** Big-endian byte pairs -> Uint16Array of codes (R, G, B, R, G, B, ...). */
export function codesFromBytes(rgb) {
  const n = rgb.length >> 1;
  const codes = new Uint16Array(n);
  for (let i = 0, k = 0; i < n; i++, k += 2) codes[i] = (rgb[k] << 8) | rgb[k + 1];
  return codes;
}

/** Manifest checksum: (sum of all code values) mod 2^32. */
export function checksumCodes(codes) {
  let sum = 0; // stays below 2^53 for any image we accept (16384^2 * 3 * 65535 < 2^53)
  for (let i = 0; i < codes.length; i++) sum += codes[i];
  return sum % 4294967296;
}

/**
 * One pass over the unfiltered bytes: checksum and conversion to half-float RGBA texels.
 * @param {Uint8Array} rgb big-endian 16-bit RGB triples
 * @param {Uint16Array} lut 65536 entries: code -> half-float bit pattern (see half.js)
 * @returns {{half: Uint16Array, sum: number}} half: width * height * 4 values, alpha = 1.0
 */
export function rgbBytesToHalfRgba(rgb, pixelCount, lut) {
  if (rgb.length !== pixelCount * 6) throw new PngError("unexpected pixel data size");
  const half = new Uint16Array(pixelCount * 4);
  let sum = 0;
  for (let i = 0, k = 0, j = 0; i < pixelCount; i++, k += 6, j += 4) {
    const r = (rgb[k] << 8) | rgb[k + 1];
    const g = (rgb[k + 2] << 8) | rgb[k + 3];
    const b = (rgb[k + 4] << 8) | rgb[k + 5];
    sum += r + g + b;
    half[j] = lut[r];
    half[j + 1] = lut[g];
    half[j + 2] = lut[b];
    half[j + 3] = 0x3c00;
  }
  return { half, sum: sum % 4294967296 };
}
