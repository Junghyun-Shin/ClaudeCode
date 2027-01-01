// Bands (RUNTIME_SPEC sections 3 and 4): an emitter whose layer is stored as several full-resolution tiles, one
// above the other, is summed exactly like one tile. The plate writer makes such bands of a tile whose PNG
// would be larger than 28 MiB (in the baked plates: the fill light of the room in the 4k tier); each band has its own file, rectangle
// and value scale (vmax).
//
// The test plate (lib/bands.py) is written by the pipeline's own plate writer with its byte limit lowered:
// emitters in two, three and four bands, borders on odd rows, bands that share their rectangles with the
// bands of another emitter and with single tiles, cropped layers, and an emitter with bands and a stretched
// tile. A second plate holds the same pictures as whole tiles.
//
// On WebGPU and WebGL2, with the accumulation target the engine chooses and with the 16-bit target forced,
// the accumulation read back from the GPU is compared with
//
//   the numpy reference (pipeline/reference_composite.py) of the plate with bands        the gate of T3
//   the numpy reference of the plate with whole tiles (what the bands stand for)         the gate of T3
//   the exact sum of the half-float texels where the manifest puts them (32-bit target)  1e-5
//
// The last one leaves no room for a band that is a row off: see the case that moves one.
//
// And while a plate loads, a layer is not in the picture before all its bands are there (on the 4k tier the
// second half of a room layer is a file of its own of about 18 MiB: the room must not appear half lit).
//
// The last case is about the installed plate: its largest tier, and every other tier that has a layer in
// bands, is loaded as a whole on both backends, and rows of the accumulation, those on both sides of every
// band border among them, are compared with the exact sum of the texels. (The largest tier is loaded also when
// the bake had no layer to split: no other browser test loads it whole.) A plate with one tier, or with the
// tier of the other browser tests as its largest, is skipped. The sum it is compared with is built from the
// tiles as the engine's own decoder reads them (decode-job.js, run in Node), placed and weighted by this
// file: it checks where and how the tiles are added, not the decoder (that is T1, engine-codec.test.mjs,
// which can be run on any tier with DEFCON_TEST_TIER).
// DEFCON_BANDS_SKIP_INSTALLED=1 leaves it out (it loads the whole tier twice: about 1 GB in the page and 1 GB
// in the software renderer for a tier of 3840 x 2400). DEFCON_BANDS_PLATES=<folder with an index.json> tries
// the tiers of another folder instead, for example a bake before it is installed.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { suite, expectBelow } from "./lib/harness.mjs";
import { createEngine, getInfo, openBrowser, readAccumulation, readAccumulationRows, sample, setTier, setWeights, waitTierShown } from "./lib/browser.mjs";
import { getReference, maxDifference, prng, relativeError } from "./lib/reference.mjs";
import { BANDS_TIER, getBandPlates } from "./lib/bands.mjs";
import { PLATES_DIR, TEST_TIER } from "./lib/paths.mjs";
import { decodeTileBytes } from "../src/engine/decode-job.js";
import { halfToFloatTable } from "../src/engine/half.js";
import { validateManifest } from "../src/engine/manifest.js";
import { buildPlan } from "../src/engine/plan.js";

const GATE = { meanRel: 5e-4, maxRel: 3e-3, floor: 1e-3 }; // T3
// Sums of the same half floats in 32-bit floats: what T3 allows between the two backends.
const EXACT = 1e-5;
const BACKENDS = ["webgpu", "webgl2"];

// Emitter -> rectangle of its layer and the heights of its bands, as lib/bands.py is meant to write them.
const BANDED = {
  "room.key": { rect: [0, 0, 96, 150], rows: [75, 75] },
  "room.fill": { rect: [0, 0, 96, 150], rows: [75, 75] },
  tri: { rect: [0, 0, 96, 150], rows: [75, 37, 38] },
  quad: { rect: [5, 3, 86, 144], rows: [36, 36, 36, 36] },
  crop: { rect: [13, 8, 71, 131], rows: [65, 66] },
  mix: { rect: [20, 11, 60, 129], rows: [64, 65] }, // and a stretched tile
};
const slug = (id) => id.replace(/\W/g, "_");
const isDirect = (tile) => tile.size[0] === tile.rect[2] && tile.size[1] === tile.rect[3];
// The plate whose tiers with bands the last case loads: the installed one, or the folder named.
const OTHER_PLATES = process.env.DEFCON_BANDS_PLATES ? path.resolve(process.env.DEFCON_BANDS_PLATES) : null;

const t = suite("Band tiles");
let plates = null;
let split = null; // manifest of the plate with bands, as stored
let sets = null; // name -> weights
let refSplit = null;
let refWhole = null;
let browser = null;
const readbacks = new Map(); // `${backend}/${format}/${set}` -> Float32Array

/** Weight sets: every emitter has its own colour; none is lit with the same weight in two sets. */
function makeSets(manifest) {
  const rnd = prng(0xba9d5001);
  const round = (v) => Math.round(v * 1e6) / 1e6;
  const colour = (lo = 0.2) => [0, 1, 2].map(() => round(lo + rnd() * (1.5 - lo)));
  const ids = manifest.emitters.map((e) => e.id);
  const out = {
    // every emitter
    all: Object.fromEntries(ids.map((id) => [id, colour()])),
    // grey weights, some emitters left out
    scalar: Object.fromEntries(ids.filter((_, i) => i % 4 !== 3).map((id) => [id, round(0.2 + rnd() * 1.3)])),
    // only the emitters with bands, one of them with a channel switched off
    bands: Object.fromEntries(Object.keys(BANDED).map((id) => [id, colour()])),
    // only emitters whose tiles are all stored 1:1 (bands and single tiles): the exact sum is known
    direct: Object.fromEntries(manifest.emitters.filter((e) => e.tiles.every(isDirect)).map((e) => [e.id, colour()])),
  };
  out.bands["room.fill"][1] = 0;
  // the same without room.key: the picture while one of its bands is still on its way
  out.bands_without_key = Object.fromEntries(Object.entries(out.bands).filter(([id]) => id !== "room.key"));
  // each emitter with bands alone: nothing else covers what its bands do
  for (const id of Object.keys(BANDED)) out[`only_${slug(id)}`] = { [id]: colour(0.5) };
  return out;
}

const decoded = new Map(); // `${file}|${vmax}` -> half floats (RGBA)
async function halfOf(plateDir, manifest, tile, vmax = tile.vmax) {
  const key = `${tile.file}|${vmax}`;
  if (!decoded.has(key)) {
    const png = new Uint8Array(fs.readFileSync(path.join(plateDir, tile.file)));
    const { half } = await decodeTileBytes(png, { width: tile.size[0], height: tile.size[1], vmax, eps: manifest.codec.eps, sum: tile.sum });
    decoded.set(key, half);
  }
  return decoded.get(key);
}

/**
 * The sum the GPU has to form, exactly: the texels as the engine decodes them (half floats) times the
 * weights, each tile at its rectangle. Only for weights that light no stretched tile.
 * @param {(tile: object, emitter: object, n: number) => {rect?: number[], vmax?: number}} [alter] a tile put
 *        somewhere else or decoded with another vmax, for the control case
 */
async function exactSum(plateDir, manifest, weights, alter = null) {
  const table = halfToFloatTable();
  const W = manifest.width;
  const acc = new Float64Array(W * manifest.height * 3);
  for (const e of manifest.emitters) {
    let w = weights[e.id];
    if (w === undefined) continue;
    if (typeof w === "number") w = [w, w, w];
    w = w.map(Math.fround);
    for (const [n, tile] of e.tiles.entries()) {
      assert.ok(isDirect(tile), `${tile.file} is stretched: no exact sum`);
      const changed = (alter && alter(tile, e, n)) || {};
      const [x0, y0, tw, th] = changed.rect || tile.rect;
      const half = await halfOf(plateDir, manifest, tile, changed.vmax === undefined ? tile.vmax : changed.vmax);
      for (let y = 0; y < th; y++) {
        for (let x = 0; x < tw; x++) {
          const src = (y * tw + x) * 4;
          const dst = ((y0 + y) * W + x0 + x) * 3;
          for (let ch = 0; ch < 3; ch++) acc[dst + ch] += w[ch] * table[half[src + ch]];
        }
      }
    }
  }
  return Float32Array.from(acc);
}

await t.test("the plates: the writer made the bands, the other plate has the same pictures as whole tiles", async (c) => {
  plates = await getBandPlates();
  split = plates.split.manifest;
  const whole = plates.whole.manifest;
  assert.deepEqual([split.width, split.height, whole.width, whole.height], [96, 150, 96, 150]);
  assert.deepEqual(split.emitters.map((e) => e.id), whole.emitters.map((e) => e.id));
  const borders = [];
  let bandTiles = 0;
  for (const e of split.emitters) {
    const w = whole.emitters.find((x) => x.id === e.id);
    const want = BANDED[e.id];
    if (!want) {
      // an emitter without bands: the same tiles on both plates
      assert.deepEqual(e.tiles, w.tiles, e.id);
      assert.equal(e.tiles.length, 1, e.id);
      continue;
    }
    const n = want.rows.length;
    const [x, y, width, height] = want.rect;
    assert.equal(height, want.rows.reduce((a, b) => a + b, 0));
    // the whole tile, and after it whatever the emitter has besides its layer
    assert.deepEqual([w.tiles[0].rect, w.tiles[0].size], [want.rect, [width, height]], `${e.id}: the whole tile`);
    assert.deepEqual(e.tiles.slice(n), w.tiles.slice(1), `${e.id}: its other tiles`);
    // the bands: one below the other, together the rectangle of the whole tile, each stored 1:1
    let top = y;
    e.tiles.slice(0, n).forEach((band, i) => {
      assert.deepEqual([band.rect, band.size], [[x, top, width, want.rows[i]], [width, want.rows[i]]], `${e.id}: band ${i}`);
      assert.equal(band.file, `layers/${e.id}.0.${i}.png`);
      assert.ok(fs.statSync(path.join(plates.split.plateDir, band.file)).size === band.bytes);
      if (i > 0) borders.push(top);
      top += want.rows[i];
      bandTiles++;
    });
    // every band has a value scale of its own, and none is that of the whole tile unless it holds its maximum
    const vmax = e.tiles.slice(0, n).map((b) => b.vmax);
    for (let i = 0; i < n; i++) for (let k = i + 1; k < n; k++) assert.ok(Math.abs(vmax[i] / vmax[k] - 1) > 0.05, `${e.id}: bands ${i} and ${k} have the same vmax`);
    assert.equal(Math.max(...vmax), w.tiles[0].vmax, `${e.id}: the largest vmax of the bands is that of the whole tile`);
    // the writer's own rule made them: the whole tile is larger than the limit it was given, no band is
    // (a band of fewer than 64 rows is never split, whatever its size)
    const made = plates.made.emitters[e.id];
    assert.ok(w.tiles[0].bytes > made.limit, `${e.id}: the whole tile (${w.tiles[0].bytes} bytes) is below the limit ${made.limit}`);
    e.tiles.slice(0, n).forEach((band, i) => assert.ok(band.bytes <= made.limit || want.rows[i] < 64, `${e.id}: band ${i} exceeds the limit`));
  }
  assert.deepEqual(Object.keys(plates.made.emitters).sort(), Object.keys(BANDED).sort());
  assert.ok(borders.some((row) => row % 2 === 1) && borders.some((row) => row % 2 === 0), `borders on odd and on even rows (${borders})`);
  // how the engine will draw it: the upper bands of three emitters and a single tile in one batch, the
  // lower bands of two and another single tile in the next, every other band on its own
  const m = validateManifest(split, "http://127.0.0.1:1/p/manifest.json");
  const plan = buildPlan(m.tiles);
  const ids = (tiles) => tiles.map((i) => m.tiles[i].id).sort();
  const batch = (rect) => plan.direct.filter((d) => d.rect.join() === rect.join()).map((d) => ids(d.tiles));
  assert.deepEqual(batch([0, 0, 96, 75]), [["one.band", "room.fill", "room.key", "tri"]]);
  assert.deepEqual(batch([0, 75, 96, 75]), [["one.low", "room.fill", "room.key"]]);
  assert.deepEqual([batch([0, 75, 96, 37]), batch([0, 112, 96, 38])], [[["tri"]], [["tri"]]]);
  assert.deepEqual([plan.groups.map((g) => ids(g.tiles)), plan.singles.map((s) => m.tiles[s.tile].id)], [[["mix", "one.far"]], ["one.wide"]]);
  sets = makeSets(split);
  c.numbers({
    plate: `${split.width}x${split.height}`,
    emitters: split.emitters.length,
    tiles: m.tiles.length,
    bandTiles,
    wholeTiles: whole.emitters.reduce((n, e) => n + e.tiles.length, 0),
    borderRows: borders.join(","),
    directBatches: plan.direct.length,
    writerLimitMiB: plates.made.writer_limit / 1048576,
    limitsUsed: Object.values(plates.made.emitters).map((x) => x.limit).join(","),
    cached: plates.cached ? 1 : 0,
  });
});

await t.test("numpy reference of both plates: the bands hold the picture of the whole tiles", async (c) => {
  assert.ok(plates && sets, "the plates are missing");
  const job = { sets: Object.fromEntries(Object.entries(sets).map(([name, weights]) => [name, { weights, acc_only: true }])) };
  refSplit = await getReference(job, plates.split.plateDir);
  refWhole = await getReference(job, plates.whole.plateDir);
  // The two plates store a layer with different value scales: each band has its own vmax, the whole tile
  // has one. A code stands for a value v within half a step, and a step is log1p(vmax / eps) / 65535 of
  // (v + eps). So the two references differ by at most one step of the coarsest tile, taken of the sum and
  // of one eps for each layer that is stored in bands, times its weight.
  const eps = split.codec.eps;
  const vmaxMax = Math.max(...[split, plates.whole.manifest].flatMap((m) => m.emitters.flatMap((e) => e.tiles.map((tile) => tile.vmax))));
  const step = 1.01 * (Math.log1p(vmaxMax / eps) / 65535);
  let worst = 0;
  let worstAllowed = 0;
  let compared = 0;
  for (const [name, weights] of Object.entries(sets)) {
    let offsets = 0; // sum of the weights of the layers in bands, in eps
    for (const id of Object.keys(BANDED)) if (weights[id] !== undefined) offsets += Math.max(...[weights[id]].flat());
    const e = relativeError(refSplit.f32(`acc_${name}.f32`), refWhole.f32(`acc_${name}.f32`), GATE.floor);
    assert.ok(e.count > 0, `${name}: nothing above the floor`);
    compared += e.count;
    const allowed = step * (1 + (offsets * eps) / GATE.floor);
    if (e.maxRel / allowed > worst / (worstAllowed || 1)) [worst, worstAllowed] = [e.maxRel, allowed];
    expectBelow(e.maxRel, allowed, `${name}: bands and whole tiles differ by more than a step of the codec`);
    expectBelow(e.maxAbsBelow, step * (GATE.floor + offsets * eps), `${name}: below the floor`);
    // and the step is far inside the gate that the GPU is held to
    expectBelow(allowed, GATE.maxRel / 4, `${name}: the codec step of this plate`);
  }
  c.numbers({ sets: Object.keys(sets).length, valuesCompared: compared, maxRelBandsVsWhole: worst, allowedThere: worstAllowed, codecStep: step, cached: refSplit.cached && refWhole.cached ? 1 : 0 });
});

/** What the test server serves besides the app: the two small plates, and the folder named for the last case. */
function mounts() {
  return { ...(plates ? plates.mounts : {}), ...(OTHER_PLATES ? { "bands-other": OTHER_PLATES } : {}) };
}

/** Light `name`, read the accumulation back and compare it with everything that is known about it. */
async function check(page, info, backend, name) {
  const weights = sets[name];
  await setWeights(page, weights);
  const got = await readAccumulation(page);
  assert.deepEqual([got.width, got.height], [split.width, split.height]);
  readbacks.set(`${backend}/${info.accumFormat}/${name}`, got.data);
  const out = { name };
  const a = relativeError(got.data, refSplit.f32(`acc_${name}.f32`), GATE.floor);
  const b = relativeError(got.data, refWhole.f32(`acc_${name}.f32`), GATE.floor);
  assert.ok(a.count > 0 && b.count > 0, `${name}: the reference has no value above the floor`);
  Object.assign(out, { meanRel: a.meanRel, maxRel: a.maxRel, maxAbsBelow: a.maxAbsBelow, wholeMeanRel: b.meanRel, wholeMaxRel: b.maxRel, wholeMaxAbsBelow: b.maxAbsBelow, values: a.count });
  const lit = split.emitters.filter((e) => weights[e.id] !== undefined);
  if (info.accumFormat === "rgba32float" && lit.every((e) => e.tiles.every(isDirect))) {
    const x = relativeError(got.data, await exactSum(plates.split.plateDir, split, weights), 1e-6);
    Object.assign(out, { exactMaxRel: x.maxRel, exactMaxAbsBelow: x.maxAbsBelow });
  }
  return out;
}

function gate(r) {
  const what = (text) => `${r.name}: ${text}`;
  expectBelow(r.meanRel, GATE.meanRel, what("mean relative error against numpy"));
  expectBelow(r.maxRel, GATE.maxRel, what("max relative error against numpy"));
  expectBelow(r.maxAbsBelow, GATE.maxRel * GATE.floor, what("max absolute error on values below 1e-3"));
  expectBelow(r.wholeMeanRel, GATE.meanRel, what("mean relative error against the whole tiles"));
  expectBelow(r.wholeMaxRel, GATE.maxRel, what("max relative error against the whole tiles"));
  expectBelow(r.wholeMaxAbsBelow, GATE.maxRel * GATE.floor, what("max absolute error against the whole tiles below 1e-3"));
  if (r.exactMaxRel !== undefined) {
    expectBelow(r.exactMaxRel, EXACT, what("difference to the exact sum of the texels"));
    expectBelow(r.exactMaxAbsBelow, 1e-9, what("light where no tile is"));
  }
}

async function runBackend(backend, accumFormat) {
  const label = `${backend} ${accumFormat === "auto" ? "(target chosen by the engine)" : `(${accumFormat} forced)`}`;
  let page = null;
  let info = null;

  await t.test(`${label}: engine starts on the plate with bands`, async (c) => {
    assert.ok(refSplit && refWhole, "reference missing");
    if (!browser) browser = await openBrowser({ mounts: mounts() });
    page = await browser.openHarness({ viewport: { width: 640, height: 400 } });
    await createEngine(page, { css: [320, 200], engine: { backend, tier: BANDS_TIER, accumFormat, platesUrl: plates.split.platesUrl, hdr: false } });
    const r = await setTier(page, BANDS_TIER);
    assert.equal(r.ok, true, `setTier: ${r.reason}`);
    info = await getInfo(page);
    assert.equal(info.backend, backend, `asked for ${backend}, got ${info.backend} (${info.backendReason})`);
    assert.deepEqual(info.plate, { width: split.width, height: split.height });
    if (accumFormat !== "auto") assert.equal(info.accumFormat, accumFormat);
    assert.equal(info.manifestSummary.tiles, split.emitters.reduce((n, e) => n + e.tiles.length, 0), "every band is a tile of the plate");
    assert.equal(info.tileFailures.length, 0, "no tile may fail");
    assert.equal(info.checksumFailures.length, 0);
    c.numbers({ accumFormat: info.accumFormat, tiles: info.manifestSummary.tiles, loadMs: Math.round(info.loadMs) });
  });

  for (const name of ["all", "scalar", "bands", "direct"]) {
    await t.test(`${label}: ${name} weights`, async (c) => {
      assert.ok(page && info, "engine did not start");
      const r = await check(page, info, backend, name);
      c.numbers({ meanRel: r.meanRel, maxRel: r.maxRel, vsWholeMeanRel: r.wholeMeanRel, vsWholeMaxRel: r.wholeMaxRel, ...(r.exactMaxRel !== undefined ? { vsExactMaxRel: r.exactMaxRel } : {}), values: r.values });
      gate(r);
    });
  }

  await t.test(`${label}: each emitter with bands alone`, async (c) => {
    assert.ok(page && info, "engine did not start");
    const worst = { meanRel: 0, maxRel: 0, wholeMaxRel: 0, exactMaxRel: 0 };
    const results = [];
    for (const id of Object.keys(BANDED)) results.push(await check(page, info, backend, `only_${slug(id)}`));
    for (const r of results) for (const k of Object.keys(worst)) worst[k] = Math.max(worst[k], r[k] || 0);
    c.numbers({ emitters: results.length, meanRel: worst.meanRel, maxRel: worst.maxRel, vsWholeMaxRel: worst.wholeMaxRel, ...(info.accumFormat === "rgba32float" ? { vsExactMaxRel: worst.exactMaxRel } : {}) });
    for (const r of results) gate(r);
    if (info.accumFormat === "rgba32float") {
      const exact = results.filter((r) => r.exactMaxRel !== undefined).map((r) => r.name);
      assert.equal(exact.length, Object.keys(BANDED).length - 1, `compared with the exact sum: ${exact}`); // all but mix
    }
  });

  await t.test(`${label}: no errors in the page`, async () => {
    assert.ok(page, "engine did not start");
    const i = await getInfo(page);
    assert.equal(i.lastError, null, i.lastError && i.lastError.message);
    assert.deepEqual(page.problems, []);
    await browser.closePage(page);
  });

  if (accumFormat !== "auto") return;
  await t.test(`${label}: a layer is not in the picture before all its bands are there`, async (c) => {
    assert.ok(refSplit, "reference missing");
    const key = split.emitters.find((e) => e.id === "room.key");
    const late = `/__mount/bands-split/${BANDS_TIER}/${key.tiles[1].file}`;
    let release = null;
    const held = new Promise((resolve) => {
      release = resolve;
    });
    browser.setIntercept(async (ctx) => {
      if (ctx.path === late) await held; // the lower band of room.key is held back
      return null;
    });
    const loading = await browser.openHarness({ viewport: { width: 640, height: 400 } });
    try {
      await createEngine(loading, { css: [320, 200], engine: { backend, tier: BANDS_TIER, platesUrl: plates.split.platesUrl, hdr: false, weights: sets.bands } });
      const total = split.emitters.reduce((n, e) => n + e.tiles.length, 0);
      await loading.waitForFunction((n) => {
        const l = window.harness.engine.info.loading;
        return !!l && l.tilesDone === n - 1;
      }, total);
      // every other tile is there, the upper band of room.key among them
      const before = await sample(loading);
      assert.ok(before.acc, "nothing on screen");
      const without = relativeError(before.acc.data, refSplit.f32("acc_bands_without_key.f32"), GATE.floor);
      const withKey = relativeError(before.acc.data, refSplit.f32("acc_bands.f32"), GATE.floor);
      const l = before.info.loading;
      assert.deepEqual([l.waitingLit, l.done, l.emittersReady, before.info.tierComplete], [1, false, l.emittersTotal - 1, false]);
      release();
      await waitTierShown(loading, BANDS_TIER);
      const after = relativeError((await readAccumulation(loading)).data, refSplit.f32("acc_bands.f32"), GATE.floor);
      c.numbers({ withoutTheLayerMaxRel: without.maxRel, sameBufferVsFullReferenceMaxRel: withKey.maxRel, afterMaxRel: after.maxRel, fractionWhileWaiting: l.fraction });
      expectBelow(without.meanRel, GATE.meanRel, "while a band is missing (reference without the emitter): mean relative error");
      expectBelow(without.maxRel, GATE.maxRel, "while a band is missing (reference without the emitter): max relative error");
      assert.ok(withKey.maxRel > 0.05, "the references with and without the emitter do not differ enough to tell");
      expectBelow(after.meanRel, GATE.meanRel, "after the band arrived: mean relative error");
      expectBelow(after.maxRel, GATE.maxRel, "after the band arrived: max relative error");
      assert.deepEqual(loading.problems, []);
    } finally {
      release();
      browser.setIntercept(null);
      await browser.closePage(loading);
    }
  });
}

await runBackend(BACKENDS[0], "auto");

await t.test("control: a band one row off, or decoded with the vmax of its neighbour, would not pass", async (c) => {
  // The readback of the first backend against sums in which one thing is wrong. (What the engine drew is
  // right, by the cases above; here the comparison itself is tried.)
  const got = [...readbacks.entries()].find(([key]) => key.startsWith(`${BACKENDS[0]}/rgba32float/direct`));
  if (!got) return c.skip("no readback of a 32-bit target to try the comparison on");
  const weights = sets.direct;
  const error = async (alter) => relativeError(got[1], await exactSum(plates.split.plateDir, split, weights, alter), GATE.floor);
  const right = await error(null);
  // the lower band of "crop" one row further down (rows 74..139 instead of 73..138)
  const moved = await error((tile, e, n) => (e.id === "crop" && n === 1 ? { rect: [tile.rect[0], tile.rect[1] + 1, tile.rect[2], tile.rect[3]] } : null));
  // the two bands of "room.key" decoded with each other's vmax
  const key = split.emitters.find((e) => e.id === "room.key");
  const swapped = await error((tile, e, n) => (e.id === "room.key" ? { vmax: key.tiles[1 - n].vmax } : null));
  // the second band of "tri" on top of the third (one rectangle for both)
  const tri = split.emitters.find((e) => e.id === "tri");
  const stacked = await error((tile, e, n) => (e.id === "tri" && n === 2 ? { rect: [0, tri.tiles[1].rect[1], tile.rect[2], tile.rect[3]] } : null));
  c.numbers({ rightMaxRel: right.maxRel, rowOffMaxRel: moved.maxRel, rowOffMeanRel: moved.meanRel, vmaxSwappedMaxRel: swapped.maxRel, vmaxSwappedMeanRel: swapped.meanRel, stackedMaxRel: stacked.maxRel });
  expectBelow(right.maxRel, EXACT, "the unchanged sum");
  for (const [what, e] of [["a band one row off", moved], ["bands with each other's vmax", swapped], ["a band in the rectangle of its neighbour", stacked]]) {
    assert.ok(e.maxRel > 100 * GATE.maxRel && e.meanRel > GATE.meanRel, `${what} would pass: max ${e.maxRel}, mean ${e.meanRel}`);
  }
});

await runBackend(BACKENDS[1], "auto");
for (const backend of BACKENDS) await runBackend(backend, "rgba16float");

await t.test("WebGPU and WebGL2 accumulate the same picture from the bands", async (c) => {
  const numbers = {};
  let compared = 0;
  for (const format of ["rgba32float", "rgba16float"]) {
    let worst = 0;
    let differing = 0;
    for (const name of Object.keys(sets)) {
      const a = readbacks.get(`webgpu/${format}/${name}`);
      const b = readbacks.get(`webgl2/${format}/${name}`);
      if (!a || !b) continue;
      compared++;
      const want = refSplit.f32(`acc_${name}.f32`);
      for (let i = 0; i < a.length; i++) {
        const d = Math.abs(a[i] - b[i]) / Math.max(want[i], GATE.floor);
        if (d > worst) worst = d;
      }
      differing += maxDifference(a, b).differing;
    }
    const tag = format === "rgba32float" ? "f32" : "f16";
    numbers[`${tag}_maxRelDiff`] = worst;
    numbers[`${tag}_differing`] = differing;
    expectBelow(worst, format === "rgba32float" ? EXACT : GATE.maxRel, `backends differ (${format})`);
  }
  c.numbers(numbers);
  assert.ok(compared > 0, "no pair of readbacks with the same target format to compare");
});

// ------------------------------------------------------------------------------------------------------------
// the installed plate

/** Rows at which a layer of the manifest goes from one band to the next: [{ id, row }]. */
function bandBorders(manifest) {
  const out = [];
  for (const e of manifest.emitters) {
    for (let i = 1; i < e.tiles.length; i++) {
      const [a, b] = [e.tiles[i - 1], e.tiles[i]];
      if (isDirect(a) && isDirect(b) && a.rect[0] === b.rect[0] && a.rect[2] === b.rect[2] && a.rect[1] + a.rect[3] === b.rect[1]) out.push({ id: e.id, row: b.rect[1] });
    }
  }
  return out;
}

/** exactSum for chosen rows of a large plate: tiles are decoded one at a time and not kept. */
async function exactRows(plateDir, manifest, weights, rows) {
  const table = halfToFloatTable();
  const W = manifest.width;
  const acc = new Float64Array(rows.length * W * 3);
  let tiles = 0;
  for (const e of manifest.emitters) {
    if (weights[e.id] === undefined) continue;
    const w = weights[e.id].map(Math.fround);
    for (const tile of e.tiles) {
      const [x0, y0, tw, th] = tile.rect;
      if (!rows.some((y) => y >= y0 && y < y0 + th)) continue;
      const png = new Uint8Array(fs.readFileSync(path.join(plateDir, tile.file)));
      const { half } = await decodeTileBytes(png, { width: tw, height: th, vmax: tile.vmax, eps: manifest.codec.eps, sum: tile.sum });
      tiles++;
      rows.forEach((y, k) => {
        if (y < y0 || y >= y0 + th) return;
        for (let x = 0; x < tw; x++) {
          const src = ((y - y0) * tw + x) * 4;
          const dst = (k * W + x0 + x) * 3;
          for (let ch = 0; ch < 3; ch++) acc[dst + ch] += w[ch] * table[half[src + ch]];
        }
      });
    }
  }
  return { data: Float32Array.from(acc), tiles };
}

await t.test("the installed plate: the largest tier, and every tier with a layer in bands, loads and adds up to the sum of its texels, on both backends", async (c) => {
  if (process.env.DEFCON_BANDS_SKIP_INSTALLED === "1") return c.skip("left out: DEFCON_BANDS_SKIP_INSTALLED=1");
  const root = OTHER_PLATES || PLATES_DIR;
  const index = JSON.parse(fs.readFileSync(path.join(root, "index.json"), "utf8"));
  const banded = [];
  const withBands = [];
  // The largest tier is loaded here whatever it holds, unless it is the tier the other browser tests run on.
  const largest = index.tiers.reduce((a, x) => (x.width * x.height > a.width * a.height ? x : a), index.tiers[0]);
  const everyday = index.tiers.some((x) => x.tier === TEST_TIER) ? TEST_TIER : index.tiers.reduce((a, x) => (x.width * x.height < a.width * a.height ? x : a), index.tiers[0]).tier;
  for (const entry of index.tiers) {
    const dir = path.join(root, path.dirname(entry.path));
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
    const borders = bandBorders(manifest);
    if (borders.length) withBands.push(entry.tier);
    if (borders.length || (entry.tier === largest.tier && entry.tier !== everyday)) banded.push({ name: entry.tier, dir, manifest, borders });
  }
  const numbers = { plate: OTHER_PLATES ? "DEFCON_BANDS_PLATES" : "installed", tiers: index.tiers.map((x) => x.tier).join(","), withBands: withBands.join(",") || "none", loaded: banded.map((x) => x.name).join(",") || "none" };
  if (!banded.length) {
    c.numbers(numbers);
    return c.skip(`the ${OTHER_PLATES ? "plate in DEFCON_BANDS_PLATES" : "installed plate"} (${numbers.tiers}) has no layer in bands, and its largest tier is the one the other tests load`);
  }
  if (!browser) browser = await openBrowser({ mounts: mounts() });
  try {
    await installedTiers(banded, numbers);
  } finally {
    c.numbers(numbers); // also when a comparison fails
  }
});

async function installedTiers(banded, numbers) {
  for (const { name, dir, manifest, borders } of banded) {
    const [W, H] = [manifest.width, manifest.height];
    // Every emitter in its own colour; one with a stretched tile stays dark (no exact sum for those).
    const rnd = prng(0xba9d4000);
    const weights = {};
    let dark = 0;
    for (const e of manifest.emitters) {
      const w = [0, 1, 2].map(() => Math.round((0.2 + rnd() * 1.3) * 1e6) / 1e6);
      if (e.tiles.every(isDirect)) weights[e.id] = w;
      else dark++;
    }
    // Rows: two on each side of every border, the first and the last of the plate, and twelve across it.
    const wanted = new Set([0, H - 1]);
    for (const b of borders) for (const d of [-2, -1, 0, 1]) wanted.add(b.row + d);
    for (let k = 0; k < 12; k++) wanted.add(Math.floor(((k + 0.5) * H) / 12));
    const rows = [...wanted].filter((y) => y >= 0 && y < H).sort((a, b) => a - b);
    const want = await exactRows(dir, manifest, weights, rows);
    const n = W * 3; // values in a row
    const row = (data, y) => data.subarray(rows.indexOf(y) * n, (rows.indexOf(y) + 1) * n);
    const tiles = manifest.emitters.reduce((sum, e) => sum + e.tiles.length, 0);
    Object.assign(numbers, { [`${name}`]: `${W}x${H}`, [`${name}_tiles`]: tiles, [`${name}_borders`]: borders.map((b) => `${b.id}@${b.row}`).join(","), [`${name}_rows`]: rows.length, [`${name}_emittersLeftDark`]: dark });
    for (const backend of BACKENDS) {
      const page = await browser.openHarness({ viewport: { width: 800, height: 500 } });
      try {
        const engine = { backend, tier: name, hdr: false, weights, ...(OTHER_PLATES ? { platesUrl: "../../__mount/bands-other/" } : {}) };
        await createEngine(page, { css: [640, 400], engine });
        const r = await setTier(page, name);
        assert.equal(r.ok, true, `${name} on ${backend}: setTier: ${r.reason}`);
        await waitTierShown(page, name, 900000);
        const info = await getInfo(page);
        const what = `${name} on ${backend} (${info.accumFormat})`;
        assert.equal(info.backend, backend, `asked for ${backend}, got ${info.backend} (${info.backendReason})`);
        assert.deepEqual([info.tier, info.plate, info.manifestSummary.tiles], [name, { width: W, height: H }, tiles], what);
        assert.deepEqual([info.tileFailures.length, info.checksumFailures.length, info.lastError], [0, 0, null], what);
        const got = await readAccumulationRows(page, rows);
        assert.deepEqual([got.width, got.height, got.data.length], [W, H, want.data.length], what);
        const exact = info.accumFormat === "rgba32float"; // sums of the same half floats in 32-bit floats
        const e = relativeError(got.data, want.data, exact ? 1e-6 : GATE.floor);
        assert.ok(e.count > n, `${what}: the rows are dark`);
        // would a band one row off be seen? The row below the first border against what the row above it holds
        const b = borders.length ? borders[0].row : null;
        const off = b === null ? { maxRel: null } : relativeError(row(got.data, b), row(want.data, b - 1), GATE.floor);
        const tag = `${name}_${backend}`;
        Object.assign(numbers, { [`${tag}_target`]: info.accumFormat, [`${tag}_maxRel`]: e.maxRel, [`${tag}_meanRel`]: e.meanRel, [`${tag}_values`]: e.count, [`${tag}_rowOffMaxRel`]: off.maxRel, [`${tag}_loadMs`]: Math.round(info.loadMs), [`${tag}_gpuMB`]: Math.round(info.gpuBytesEstimate / 1048576) });
        if (exact) {
          // one rounding of a 32-bit float for each tile that is added, and one for its weight
          expectBelow(e.maxRel, Math.max(EXACT, manifest.emitters.length * 2 ** -23), `${what}: difference to the exact sum of the texels`);
          expectBelow(e.maxAbsBelow, 1e-9, `${what}: light where no tile is`);
        } else {
          expectBelow(e.meanRel, GATE.meanRel, `${what}: mean relative error against the sum of the texels`);
          expectBelow(e.maxRel, GATE.maxRel, `${what}: max relative error against the sum of the texels`);
          expectBelow(e.maxAbsBelow, GATE.maxRel * GATE.floor, `${what}: max absolute error below 1e-3`);
        }
        // (The rows on both sides of the border have to differ by far more than the comparison allows, or a
        // band that is a row off would pass: a hundred times the exact comparison, ten times the gate of T3
        // with a 16-bit target.)
        if (b !== null) assert.ok(off.maxRel > (exact ? 100 * EXACT : 10 * GATE.maxRel), `${what}: the rows on both sides of the border at ${b} are too much alike to tell a band that is a row off (${off.maxRel})`);
        assert.deepEqual(page.problems, [], what);
      } finally {
        await browser.closePage(page);
      }
    }
  }
}

if (browser) await browser.close();
await t.done();
