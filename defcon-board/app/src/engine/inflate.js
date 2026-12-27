// Pure JavaScript zlib (RFC 1950) / DEFLATE (RFC 1951) decoder.
//
// The engine inflates PNG data with DecompressionStream('deflate'). This module is the fallback for
// runtimes without it (older Safari / Firefox) and the cross-check used by the codec test. It is written for
// clarity and reasonable speed (table-driven Huffman decoding, about 60 to 100 MB/s of output).

export class InflateError extends Error {
  constructor(message) {
    super(message);
    this.name = "InflateError";
  }
}

const LEN_BASE = new Uint16Array([
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
]);
const LEN_EXTRA = new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0]);
const DIST_BASE = new Uint16Array([
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145,
  8193, 12289, 16385, 24577,
]);
const DIST_EXTRA = new Uint8Array([
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
]);
const CL_ORDER = new Uint8Array([16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]);

/**
 * Canonical Huffman decoding table. Entry = (symbol << 4) | codeLength, indexed by the next `bits` input bits
 * (LSB first). Entries that no code maps to stay 0, which the decoder reports as corrupt data.
 */
function buildTable(lengths, count) {
  const blCount = new Uint16Array(16);
  let maxLen = 0;
  for (let i = 0; i < count; i++) {
    const l = lengths[i];
    if (l) {
      blCount[l]++;
      if (l > maxLen) maxLen = l;
    }
  }
  if (maxLen === 0) return { table: new Uint16Array(2), bits: 1 };
  const nextCode = new Uint16Array(16);
  let code = 0;
  for (let l = 1; l <= maxLen; l++) {
    code = (code + blCount[l - 1]) << 1;
    nextCode[l] = code;
  }
  // Over-subscribed code sets are invalid; incomplete ones are tolerated (RFC 1951 allows a single distance code).
  let left = 1;
  for (let l = 1; l <= maxLen; l++) {
    left = (left << 1) - blCount[l];
    if (left < 0) throw new InflateError("over-subscribed Huffman code");
  }
  const size = 1 << maxLen;
  const table = new Uint16Array(size);
  for (let sym = 0; sym < count; sym++) {
    const l = lengths[sym];
    if (!l) continue;
    let c = nextCode[l]++;
    let rev = 0;
    for (let i = 0; i < l; i++) {
      rev = (rev << 1) | (c & 1);
      c >>= 1;
    }
    const entry = (sym << 4) | l;
    for (let j = rev; j < size; j += 1 << l) table[j] = entry;
  }
  return { table, bits: maxLen };
}

let fixedTables = null;
function getFixedTables() {
  if (!fixedTables) {
    const ll = new Uint8Array(288);
    for (let i = 0; i < 144; i++) ll[i] = 8;
    for (let i = 144; i < 256; i++) ll[i] = 9;
    for (let i = 256; i < 280; i++) ll[i] = 7;
    for (let i = 280; i < 288; i++) ll[i] = 8;
    const d = new Uint8Array(30).fill(5);
    fixedTables = { lit: buildTable(ll, 288), dist: buildTable(d, 30) };
  }
  return fixedTables;
}

/**
 * Inflate a zlib stream.
 * @param {Uint8Array} input zlib-wrapped deflate data
 * @param {number} [expectedSize] exact output size when known (PNG rows); otherwise the buffer grows
 * @returns {Uint8Array}
 */
export function inflateZlibSync(input, expectedSize) {
  const n = input.length;
  if (n < 2) throw new InflateError("zlib stream too short");
  const cmf = input[0];
  const flg = input[1];
  if ((cmf & 15) !== 8 || cmf >> 4 > 7) throw new InflateError("not a deflate zlib stream");
  if (((cmf << 8) | flg) % 31 !== 0) throw new InflateError("bad zlib header check");
  if (flg & 0x20) throw new InflateError("zlib preset dictionary is not supported");

  const fixedSize = expectedSize !== undefined && expectedSize !== null;
  let out = new Uint8Array(fixedSize ? expectedSize : Math.max(1024, n * 4));
  let op = 0;
  let pos = 2;
  let bitBuf = 0;
  let bitCnt = 0;

  // Zero bits fed after the end of the input. A valid zlib stream ends with a 4-byte Adler-32, so the decoder's
  // read-ahead never needs more than that; anything beyond means the stream is truncated.
  let padded = 0;
  const pad = () => {
    if (++padded > 4) throw new InflateError("unexpected end of deflate data");
    return 0;
  };

  const grow = (need) => {
    if (fixedSize) throw new InflateError("inflated data is larger than expected");
    let cap = out.length * 2;
    while (cap < need) cap *= 2;
    const next = new Uint8Array(cap);
    next.set(out.subarray(0, op));
    out = next;
  };

  let final = 0;
  while (!final) {
    // block header
    while (bitCnt < 3) {
      if (pos >= n) throw new InflateError("unexpected end of deflate data");
      bitBuf |= input[pos++] << bitCnt;
      bitCnt += 8;
    }
    final = bitBuf & 1;
    const type = (bitBuf >> 1) & 3;
    bitBuf >>>= 3;
    bitCnt -= 3;

    if (type === 0) {
      // stored block: skip to the byte boundary; whole bytes still in the bit buffer are part of the block
      bitBuf >>>= bitCnt & 7;
      bitCnt -= bitCnt & 7;
      pos -= bitCnt >> 3;
      bitBuf = 0;
      bitCnt = 0;
      if (pos + 4 > n) throw new InflateError("unexpected end of deflate data");
      const len = input[pos] | (input[pos + 1] << 8);
      const nlen = input[pos + 2] | (input[pos + 3] << 8);
      pos += 4;
      if ((len ^ 0xffff) !== nlen) throw new InflateError("stored block length check failed");
      if (pos + len > n) throw new InflateError("unexpected end of deflate data");
      if (op + len > out.length) grow(op + len);
      out.set(input.subarray(pos, pos + len), op);
      op += len;
      pos += len;
      continue;
    }
    if (type === 3) throw new InflateError("invalid deflate block type");

    let lit;
    let dist;
    if (type === 1) {
      ({ lit, dist } = getFixedTables());
    } else {
      while (bitCnt < 14) {
        if (pos >= n) throw new InflateError("unexpected end of deflate data");
        bitBuf |= input[pos++] << bitCnt;
        bitCnt += 8;
      }
      const hlit = (bitBuf & 31) + 257;
      const hdist = ((bitBuf >> 5) & 31) + 1;
      const hclen = ((bitBuf >> 10) & 15) + 4;
      bitBuf >>>= 14;
      bitCnt -= 14;
      if (hlit > 286 || hdist > 30) throw new InflateError("too many length or distance codes");
      const clLens = new Uint8Array(19);
      for (let i = 0; i < hclen; i++) {
        while (bitCnt < 3) {
          if (pos >= n) throw new InflateError("unexpected end of deflate data");
          bitBuf |= input[pos++] << bitCnt;
          bitCnt += 8;
        }
        clLens[CL_ORDER[i]] = bitBuf & 7;
        bitBuf >>>= 3;
        bitCnt -= 3;
      }
      const cl = buildTable(clLens, 19);
      const clMask = (1 << cl.bits) - 1;
      const lens = new Uint8Array(hlit + hdist);
      let i = 0;
      while (i < hlit + hdist) {
        while (bitCnt < cl.bits + 7) {
          // 7 bits covers the longest repeat count
          bitBuf |= (pos < n ? input[pos++] : pad()) << bitCnt;
          bitCnt += 8;
        }
        const e = cl.table[bitBuf & clMask];
        const l = e & 15;
        if (!l) throw new InflateError("invalid code length code");
        bitBuf >>>= l;
        bitCnt -= l;
        const sym = e >> 4;
        if (sym < 16) {
          lens[i++] = sym;
        } else {
          let rep;
          let val = 0;
          if (sym === 16) {
            if (i === 0) throw new InflateError("repeat with no previous code length");
            val = lens[i - 1];
            rep = 3 + (bitBuf & 3);
            bitBuf >>>= 2;
            bitCnt -= 2;
          } else if (sym === 17) {
            rep = 3 + (bitBuf & 7);
            bitBuf >>>= 3;
            bitCnt -= 3;
          } else {
            rep = 11 + (bitBuf & 127);
            bitBuf >>>= 7;
            bitCnt -= 7;
          }
          if (i + rep > hlit + hdist) throw new InflateError("code length repeat overruns the table");
          while (rep--) lens[i++] = val;
        }
      }
      if (lens[256] === 0) throw new InflateError("missing end-of-block code");
      lit = buildTable(lens.subarray(0, hlit), hlit);
      dist = buildTable(lens.subarray(hlit), hdist);
    }

    const litTable = lit.table;
    const litMask = (1 << lit.bits) - 1;
    const distTable = dist.table;
    const distMask = (1 << dist.bits) - 1;
    for (;;) {
      // Keep at least 15 + 5 bits available: one length code plus its extra bits (bitBuf holds up to 32 bits).
      while (bitCnt < 20) {
        bitBuf |= (pos < n ? input[pos++] : pad()) << bitCnt;
        bitCnt += 8;
      }
      let e = litTable[bitBuf & litMask];
      let l = e & 15;
      if (!l) throw new InflateError("invalid literal/length code");
      bitBuf >>>= l;
      bitCnt -= l;
      let sym = e >> 4;
      if (sym < 256) {
        if (op >= out.length) grow(op + 1);
        out[op++] = sym;
        continue;
      }
      if (sym === 256) break;
      sym -= 257;
      if (sym > 28) throw new InflateError("invalid length symbol");
      let len = LEN_BASE[sym];
      const lx = LEN_EXTRA[sym];
      if (lx) {
        len += bitBuf & ((1 << lx) - 1);
        bitBuf >>>= lx;
        bitCnt -= lx;
      }
      while (bitCnt < 15) {
        bitBuf |= (pos < n ? input[pos++] : pad()) << bitCnt;
        bitCnt += 8;
      }
      e = distTable[bitBuf & distMask];
      l = e & 15;
      if (!l) throw new InflateError("invalid distance code");
      bitBuf >>>= l;
      bitCnt -= l;
      sym = e >> 4;
      if (sym > 29) throw new InflateError("invalid distance symbol");
      let d = DIST_BASE[sym];
      const dx = DIST_EXTRA[sym];
      if (dx) {
        while (bitCnt < dx) {
          bitBuf |= (pos < n ? input[pos++] : pad()) << bitCnt;
          bitCnt += 8;
        }
        d += bitBuf & ((1 << dx) - 1);
        bitBuf >>>= dx;
        bitCnt -= dx;
      }
      if (d > op) throw new InflateError("distance reaches before the start of the output");
      if (op + len > out.length) grow(op + len);
      let from = op - d;
      if (d >= len) {
        out.copyWithin(op, from, from + len);
        op += len;
      } else {
        // overlapping copy must run byte by byte
        while (len--) out[op++] = out[from++];
      }
    }
  }
  // Padding bits may be read ahead but must never be consumed: the data ended inside a block.
  if (padded && 8 * (pos - 2 + padded) - bitCnt > 8 * (n - 2)) {
    throw new InflateError("unexpected end of deflate data");
  }
  if (fixedSize && op !== expectedSize) {
    throw new InflateError(`inflated ${op} bytes, expected ${expectedSize}`);
  }
  return op === out.length ? out : out.subarray(0, op);
}
