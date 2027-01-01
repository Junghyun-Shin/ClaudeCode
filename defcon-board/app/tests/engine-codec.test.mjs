// T1 codec (RUNTIME_SPEC section 10): decode every tile of the test tier of the installed plate (1k, or the
// tier named by DEFCON_TEST_TIER: lib/paths.mjs) with the engine's own PNG16 decoder; checksums must match the
// manifest. Plus: cross-check against the Python reference decoder, the JavaScript inflate fallback, every PNG
// row filter, the float -> half conversion and the error paths.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

import { suite } from "./lib/harness.mjs";
import { APP_ROOT, CACHE_DIR, PLATE_DIR, TEST_TIER, ensureDir, readManifest } from "./lib/paths.mjs";
import { getReference, prng } from "./lib/reference.mjs";
import { startServer } from "../tools/serve.mjs";

import { decodeTileBytes, runDecodeJob, DecodeError } from "../src/engine/decode-job.js";
import { decodePng16Bytes, codesFromBytes, checksumCodes, parsePng16, PngError, hasDecompressionStream } from "../src/engine/png16.js";
import { inflateZlibSync, InflateError } from "../src/engine/inflate.js";
import { toHalf, fromHalf, halfToFloatTable, buildLog16HalfLut, decodeLog16 } from "../src/engine/half.js";

const t = suite("T1 codec");
const manifest = readManifest();
const eps = manifest.codec.eps;
const tiles = manifest.emitters.flatMap((e) => e.tiles.map((tile) => ({ ...tile, emitter: e.id })));
const tileJob = (tile) => ({ width: tile.size[0], height: tile.size[1], vmax: tile.vmax, eps, sum: tile.sum });
const read = (tile) => new Uint8Array(fs.readFileSync(path.join(PLATE_DIR, tile.file)));
/** The folder of the test tier as the server of the app names it ("plates/1k"). */
const PLATE_PATH = path.relative(APP_ROOT, PLATE_DIR).split(path.sep).join("/");

const decoded = new Map(); // file -> half (kept for the fallback comparison)

await t.test(`decode every tile of the ${TEST_TIER} plate, checksums match the manifest`, async (c) => {
  assert.equal(hasDecompressionStream(), true, "DecompressionStream must exist in this Node");
  let texels = 0;
  let bytes = 0;
  const t0 = performance.now();
  for (const tile of tiles) {
    const png = read(tile);
    bytes += png.length;
    const { half, sum } = await decodeTileBytes(png, tileJob(tile)); // throws on a checksum mismatch
    assert.equal(sum, tile.sum, tile.file);
    assert.equal(half.length, tile.size[0] * tile.size[1] * 4, tile.file);
    assert.equal(png.length, tile.bytes, `${tile.file}: size differs from the manifest`);
    texels += tile.size[0] * tile.size[1];
    decoded.set(tile.file, half);
  }
  const ms = performance.now() - t0;
  assert.equal(bytes, manifest.bytes, "sum of tile sizes equals manifest.bytes");
  c.numbers({ tiles: tiles.length, emitters: manifest.emitters.length, texels, pngMB: +(bytes / 1048576).toFixed(2), decodeMs: Math.round(ms), mtexelPerS: +((texels / ms) * 1e-3).toFixed(1) });
});

await t.test("JavaScript inflate fallback decodes every tile to the same texels", async (c) => {
  const t0 = performance.now();
  let n = 0;
  for (const tile of tiles) {
    const { half } = await decodeTileBytes(read(tile), tileJob(tile), { forceFallback: true });
    const ref = decoded.get(tile.file);
    assert.equal(Buffer.compare(Buffer.from(half.buffer), Buffer.from(ref.buffer)), 0, tile.file);
    n++;
  }
  c.numbers({ tiles: n, decodeMs: Math.round(performance.now() - t0) });
});

await t.test("codes and half floats equal the Python reference decoder on sample tiles", async (c) => {
  // One tile per kind of emitter. Where the plate stores a tile at reduced size (the development plate does,
  // the bake stores every tile at full size) the samples include one of each sort.
  const pick = (emitter, scaled) => {
    const own = tiles.filter((x) => x.emitter === emitter);
    const hit = own.find((x) => (x.size[0] !== x.rect[2]) === scaled) || own[0];
    assert.ok(hit, `the plate has no tile of ${emitter}`);
    return hit.file;
  };
  const samples = [
    pick("room.key", false),
    pick("led.0.a", false),
    pick("led.5.mr", true),
    pick("level.3", false),
    pick("sign", true),
    pick("lamp.days.green", false),
  ];
  const ref = await getReference({ sets: {}, displays: [], peaks: [], codec_samples: samples });
  let values = 0;
  let halfMismatch = 0;
  let halfMaxUlp = 0;
  for (let n = 0; n < samples.length; n++) {
    const tile = tiles.find((x) => x.file === samples[n]);
    const { rgb } = await decodePng16Bytes(read(tile));
    const codes = codesFromBytes(rgb);
    const refCodes = ref.u16(`codes_${n}.u16`);
    assert.equal(codes.length, refCodes.length, samples[n]);
    for (let i = 0; i < codes.length; i++) {
      if (codes[i] !== refCodes[i]) assert.fail(`${samples[n]}: code ${i} is ${codes[i]}, reference ${refCodes[i]}`);
    }
    assert.equal(checksumCodes(codes), tile.sum);
    assert.equal(ref.meta.codec_samples[n].sum, tile.sum);
    // half floats: the reference decodes to float32 and numpy rounds that to float16
    const refHalf = ref.u16(`half_${n}.u16`);
    const half = decoded.get(tile.file);
    for (let i = 0, j = 0; i < refHalf.length; i += 3, j += 4) {
      for (let k = 0; k < 3; k++) {
        const d = Math.abs(half[j + k] - refHalf[i + k]);
        if (d) {
          halfMismatch++;
          if (d > halfMaxUlp) halfMaxUlp = d;
        }
      }
      assert.equal(half[j + 3], 0x3c00);
    }
    values += refHalf.length;
  }
  c.numbers({ sampleTiles: samples.length, values, halfMismatches: halfMismatch, halfMaxUlp, pythonSeconds: +ref.seconds.toFixed(1), cached: ref.cached });
  // expm1 implementations may differ in the last bit; that can move a value across a rounding boundary only rarely
  assert.ok(halfMismatch <= values * 1e-6 && halfMaxUlp <= 1, `half-float mismatches: ${halfMismatch} (max ${halfMaxUlp} ulp)`);
});

await t.test("float -> half conversion equals numpy for 200k values (normal, subnormal, ties, overflow)", async (c) => {
  const rnd = prng(0xfeed);
  const n = 200000;
  const v = new Float32Array(n);
  const u = new Uint32Array(v.buffer);
  let i = 0;
  // exact ties and their neighbours
  for (let h = 0; h < 0x7c00 && i < 60000; h += 13) {
    const a = fromHalf(h);
    const b = fromHalf(h + 1);
    v[i++] = (a + b) / 2;
    v[i++] = Math.fround((a + b) / 2) * (1 + 1.2e-7);
    v[i++] = Math.fround((a + b) / 2) * (1 - 1.2e-7);
  }
  for (const x of [0, 2 ** -25, 2 ** -24, 2 ** -25 * 1.0000001, 2 ** -26, 65504, 65519.99, 65520, 1e30, 6.0975e-5, 6.1035e-5]) v[i++] = x;
  for (; i < n - 20000; i++) v[i] = Math.exp((rnd() - 0.5) * 40); // log-uniform over many decades
  for (; i < n; i++) u[i] = (rnd() * 0x7f800000) >>> 0; // any positive finite float32 bit pattern
  const file = path.join(ensureDir(CACHE_DIR), "half_values.f32");
  fs.writeFileSync(file, Buffer.from(v.buffer));
  const ref = await getReference({ sets: {}, displays: [], peaks: [], half_values: file });
  const expected = ref.u16("half_values.u16");
  assert.equal(expected.length, n);
  const table = halfToFloatTable();
  for (let k = 0; k < n; k++) {
    const h = toHalf(v[k]);
    if (h !== expected[k]) assert.fail(`toHalf(${v[k]}) = 0x${h.toString(16)}, numpy gives 0x${expected[k].toString(16)}`);
    if (h < 0x7c00) assert.equal(table[h], fromHalf(h));
  }
  assert.equal(toHalf(-1.5), 0xbe00);
  assert.equal(fromHalf(0x3c00), 1);
  assert.equal(fromHalf(0x0001), 2 ** -24);
  assert.ok(Number.isNaN(fromHalf(toHalf(NaN))));
  c.numbers({ values: n });
});

await t.test("log16 table: endpoints, monotonic, relative error of the half representation", async (c) => {
  let worst = 0;
  for (const vmax of [0.000941893202252686, 0.1785, 0.6723, 2.224, 7.705661773681641]) {
    const lut = buildLog16HalfLut(vmax, eps);
    assert.equal(lut[0], 0);
    assert.ok(Math.abs(fromHalf(lut[65535]) - vmax) <= vmax * 2 ** -11);
    let prev = -1;
    for (let code = 0; code < 65536; code++) {
      const h = lut[code];
      assert.ok(h >= prev, "monotonic");
      prev = h;
      const exact = decodeLog16(code, vmax, eps);
      if (exact > 2 ** -14) worst = Math.max(worst, Math.abs(fromHalf(h) - exact) / exact);
    }
  }
  assert.ok(worst <= 2 ** -11 * 1.0001, `relative error ${worst}`);
  assert.equal(buildLog16HalfLut(0, eps)[65535], 0, "vmax 0 decodes to zero");
  assert.throws(() => buildLog16HalfLut(-1, eps), RangeError);
  c.numbers({ maxRelErrOfHalf: worst });
});

// ---- synthetic PNGs ---------------------------------------------------------------------------------------

function crc32(buf) {
  return zlib.crc32 ? zlib.crc32(buf) : 0;
}
function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])) >>> 0, 0);
  return Buffer.concat([head, data, crc]);
}
/** Encode codes (Uint16Array RGB) as a 16-bit RGB PNG with a chosen filter per row. */
function encodePng16(codes, w, h, filterOf, { idatSplit = 0, level = 6, depth = 16, ctype = 2, interlace = 0 } = {}) {
  const stride = w * 6;
  const cur = Buffer.alloc(stride * h);
  for (let i = 0; i < codes.length; i++) cur.writeUInt16BE(codes[i], i * 2);
  const rows = Buffer.alloc(h * (stride + 1));
  for (let y = 0; y < h; y++) {
    const f = filterOf(y);
    rows[y * (stride + 1)] = f;
    for (let x = 0; x < stride; x++) {
      const a = x >= 6 ? cur[y * stride + x - 6] : 0;
      const b = y ? cur[(y - 1) * stride + x] : 0;
      const cc = y && x >= 6 ? cur[(y - 1) * stride + x - 6] : 0;
      let pred = 0;
      if (f === 1) pred = a;
      else if (f === 2) pred = b;
      else if (f === 3) pred = (a + b) >> 1;
      else if (f === 4) {
        const p = a + b - cc;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - cc);
        pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : cc;
      }
      rows[y * (stride + 1) + 1 + x] = (cur[y * stride + x] - pred) & 255;
    }
  }
  const z = level === 0 ? zlib.deflateSync(rows, { level: 0 }) : zlib.deflateSync(rows, { level });
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = depth;
  ihdr[9] = ctype;
  ihdr[12] = interlace;
  const parts = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("tEXt", Buffer.from("k\0v"))];
  if (idatSplit > 0) for (let o = 0; o < z.length; o += idatSplit) parts.push(chunk("IDAT", z.subarray(o, o + idatSplit)));
  else parts.push(chunk("IDAT", z));
  parts.push(chunk("IEND", Buffer.alloc(0)));
  return new Uint8Array(Buffer.concat(parts));
}

function randomCodes(w, h, seed, smooth) {
  const rnd = prng(seed);
  const codes = new Uint16Array(w * h * 3);
  for (let i = 0; i < codes.length; i++) {
    codes[i] = smooth ? Math.min(65535, Math.max(0, Math.round(20000 + 15000 * Math.sin(i / 37) + rnd() * 600))) : (rnd() * 65536) | 0;
  }
  return codes;
}

await t.test("every PNG row filter (0..4), mixed filters, split IDAT, stored and fixed-Huffman blocks", async (c) => {
  let pngs = 0;
  const check = async (codes, w, h, filterOf, options, what) => {
    const png = encodePng16(codes, w, h, filterOf, options);
    for (const forceFallback of [false, true]) {
      const { width, height, rgb } = await decodePng16Bytes(png, { forceFallback });
      assert.equal(width, w);
      assert.equal(height, h);
      const got = codesFromBytes(rgb);
      for (let i = 0; i < codes.length; i++) if (got[i] !== codes[i]) assert.fail(`${what}: code ${i} differs (fallback=${forceFallback})`);
    }
    pngs++;
  };
  for (const [w, h] of [[1, 1], [2, 3], [17, 9], [64, 33]]) {
    for (const smooth of [false, true]) {
      const codes = randomCodes(w, h, w * 131 + h + (smooth ? 7 : 0), smooth);
      for (let f = 0; f <= 4; f++) await check(codes, w, h, () => f, {}, `${w}x${h} filter ${f}`);
      await check(codes, w, h, (y) => (y * 3 + 1) % 5, {}, `${w}x${h} mixed`);
      await check(codes, w, h, (y) => 4 - (y % 5), { idatSplit: 1 }, `${w}x${h} 1-byte IDAT chunks`);
      await check(codes, w, h, (y) => y % 5, { idatSplit: 7, level: 0 }, `${w}x${h} stored blocks`);
      await check(codes, w, h, (y) => y % 5, { level: 1 }, `${w}x${h} level 1`);
    }
  }
  // long runs (overlapping copies) and a zlib stream with fixed Huffman blocks
  const flat = new Uint16Array(40 * 20 * 3).fill(0x1234);
  await check(flat, 40, 20, () => 0, {}, "constant image");
  const fixed = zlib.deflateSync(Buffer.from("aaaaaaaaaabbbbbbbbbbaaaaaaaaaabbbbbbbbbb hello hello hello"), { strategy: zlib.constants.Z_FIXED });
  assert.equal(Buffer.from(inflateZlibSync(new Uint8Array(fixed))).toString(), "aaaaaaaaaabbbbbbbbbbaaaaaaaaaabbbbbbbbbb hello hello hello");
  c.numbers({ pngs });
});

await t.test("corrupt and unsupported files are rejected with clear errors", async () => {
  const w = 8;
  const h = 5;
  const codes = randomCodes(w, h, 99, true);
  const sum = checksumCodes(codes);
  const good = encodePng16(codes, w, h, (y) => y % 5);
  const job = { width: w, height: h, vmax: 2, eps, sum };
  await decodeTileBytes(good, job);

  await assert.rejects(decodeTileBytes(good, { ...job, sum: (sum + 1) >>> 0 }), (e) => e instanceof DecodeError && e.code === "checksum" && e.expected === ((sum + 1) >>> 0) && e.got === sum);
  await assert.rejects(decodeTileBytes(good, { ...job, width: w + 1 }), (e) => e instanceof PngError && /manifest says/.test(e.message));
  await assert.rejects(decodeTileBytes(good.subarray(0, good.length - 20), job), (e) => e instanceof PngError && e.code === "png");
  await assert.rejects(decodeTileBytes(good.subarray(0, 20), job), PngError);
  const badSig = good.slice();
  badSig[1] = 0x51;
  await assert.rejects(decodeTileBytes(badSig, job), /signature/);
  await assert.rejects(decodeTileBytes(encodePng16(codes, w, h, () => 0, { depth: 8 }), job), /16-bit RGB/);
  await assert.rejects(decodeTileBytes(encodePng16(codes, w, h, () => 0, { ctype: 6 }), job), /16-bit RGB/);
  await assert.rejects(decodeTileBytes(encodePng16(codes, w, h, () => 0, { interlace: 1 }), job), /interlaced/);
  await assert.rejects(decodeTileBytes(encodePng16(codes, w, h, () => 7), job), /row filter 7/);
  // damaged zlib stream: both inflate paths must fail cleanly (or deliver data that fails the checksum)
  const { idat } = parsePng16(good);
  const idatOffset = idat.byteOffset - good.byteOffset;
  for (const forceFallback of [false, true]) {
    const broken = good.slice();
    for (let k = 4; k < 12; k++) broken[idatOffset + k] ^= 0x5a;
    await assert.rejects(decodeTileBytes(broken, job, { forceFallback }), (e) => e.code === "png" || e.code === "checksum");
    const short = encodePng16(codes.subarray(0, w * (h - 1) * 3), w, h - 1, (y) => y % 5); // fewer rows than the manifest says
    await assert.rejects(decodeTileBytes(short, job, { forceFallback }), PngError);
  }
  assert.throws(() => inflateZlibSync(new Uint8Array([0x78, 0x9c, 0x03])), InflateError);
  assert.throws(() => inflateZlibSync(new Uint8Array([0x00, 0x00])), InflateError);
  assert.throws(() => parsePng16(new Uint8Array(10)), PngError);
});

await t.test("download: retry on 503 and on a damaged transfer, no retry on 404, abort", async (c) => {
  const tile = tiles.find((x) => x.emitter === "lamp.days.red");
  const hits = new Map();
  const server = await startServer({
    intercept: ({ path: p, query }) => {
      const mode = query.get("mode");
      if (!mode) return undefined;
      const n = (hits.get(mode) || 0) + 1;
      hits.set(mode, n);
      if (mode === "flaky" && n <= 2) return { status: 503, body: "busy" };
      if (mode === "damaged" && n === 1) return { transform: (b) => { const x = Buffer.from(b); x[x.length - 40] ^= 0xff; return x; } };
      if (mode === "always-bad") return { transform: (b) => { const x = Buffer.from(b); x[x.length - 40] ^= 0xff; return x; } };
      if (mode === "gone") return { status: 404, body: "no" };
      if (mode === "slow") return { throttleBps: 20000 };
      return undefined;
    },
  });
  try {
    const url = (mode) => `${server.url}${PLATE_PATH}/${tile.file}?mode=${mode}`;
    const job = (mode) => ({ url: url(mode), ...tileJob(tile), keepPng: true });
    const progress = [];
    const ok = await runDecodeJob(job("plain"), { onProgress: (l, tot) => progress.push([l, tot]) });
    assert.equal(ok.attempts, 1);
    assert.equal(ok.bytes, tile.bytes);
    assert.equal(ok.png.length, tile.bytes);
    assert.deepEqual(progress.at(-1), [tile.bytes, tile.bytes]);
    assert.equal(Buffer.compare(Buffer.from(ok.half.buffer), Buffer.from(decoded.get(tile.file).buffer)), 0);

    const flaky = await runDecodeJob(job("flaky"));
    assert.equal(flaky.attempts, 3, "two 503 responses, then success");

    const damaged = await runDecodeJob(job("damaged"));
    assert.equal(damaged.attempts, 2, "a damaged transfer is fetched once more");

    await assert.rejects(runDecodeJob(job("always-bad")), (e) => (e.code === "checksum" || e.code === "png") && e.attempts === 2);
    await assert.rejects(runDecodeJob(job("gone")), (e) => e.code === "http" && e.status === 404 && e.attempts === 1);
    assert.equal(hits.get("gone"), 1);

    const ctrl = new AbortController();
    const slow = runDecodeJob(job("slow"), { signal: ctrl.signal });
    setTimeout(() => ctrl.abort(), 150);
    await assert.rejects(slow, (e) => e.code === "aborted");

    await assert.rejects(runDecodeJob({ ...job("slow"), stallMs: 1, retries: 1 }), (e) => e.code === "network" && e.attempts === 2);
    c.numbers({ flakyAttempts: flaky.attempts, damagedAttempts: damaged.attempts });
  } finally {
    await server.close();
  }
});

await t.done();
