// T3 sum (RUNTIME_SPEC sections 4 and 10): the accumulation buffer read back from the GPU equals the numpy
// reference (pipeline/reference_composite.py) within mean relative error 5e-4 and max relative error 3e-3 on
// values above 1e-3, for the reference state, random scalar weights and random RGB weights, on WebGPU and
// WebGL2.
//
// Beyond the three sets the spec names: a set with the room lights off (the far-field light of the device's
// own lamps is then the whole picture, which is the hardest case for a 16-bit target), and both backends
// again with the accumulation target forced to 16-bit float, the format a device without float32 blending
// gets. Nothing here depends on the plate's content: sizes, emitters and weights come from the manifest.

import assert from "node:assert/strict";

import { suite, expectBelow } from "./lib/harness.mjs";
import { createEngine, getInfo, openBrowser, readAccumulation, setTier, setWeights } from "./lib/browser.mjs";
import { getMainReference, maxDifference, relativeError } from "./lib/reference.mjs";
import { TEST_TIER, readManifest } from "./lib/paths.mjs";

const GATE = { meanRel: 5e-4, maxRel: 3e-3, floor: 1e-3 };
const SETS = ["default", "scalar", "rgb", "dark"];
const BACKENDS = ["webgpu", "webgl2"];

const t = suite("T3 sum");
const manifest = readManifest();
let ref = null;
let browser = null;
const readbacks = new Map(); // `${backend}/${format}/${set}` -> Float32Array

await t.test("numpy reference for the weight sets", async (c) => {
  ref = await getMainReference();
  assert.equal(ref.meta.width, manifest.width);
  assert.equal(ref.meta.height, manifest.height);
  const lit = (set) => Object.keys(ref.json(`weights_${set}.json`)).length;
  c.numbers({
    plate: `${ref.meta.width}x${ref.meta.height}`,
    emitters: manifest.emitters.length,
    litDefault: lit("default"),
    litScalar: lit("scalar"),
    litRgb: lit("rgb"),
    litDark: lit("dark"),
    cached: ref.cached ? 1 : 0,
    seconds: +ref.seconds.toFixed(1),
  });
});

async function runBackend(backend, accumFormat) {
  const label = `${backend} ${accumFormat === "auto" ? "(target chosen by the engine)" : `(${accumFormat} forced)`}`;
  let page = null;
  let info = null;

  await t.test(`${label}: engine starts on the ${TEST_TIER} tier`, async (c) => {
    assert.ok(ref, "reference missing");
    if (!browser) browser = await openBrowser();
    page = await browser.openHarness({ viewport: { width: 640, height: 400 } });
    await createEngine(page, { css: [320, 200], engine: { backend, tier: TEST_TIER, accumFormat } });
    const r = await setTier(page, TEST_TIER);
    assert.equal(r.ok, true, `setTier: ${r.reason}`);
    info = await getInfo(page);
    assert.equal(info.backend, backend, `asked for ${backend}, got ${info.backend} (${info.backendReason})`);
    assert.equal(info.tier, TEST_TIER);
    assert.deepEqual(info.plate, { width: manifest.width, height: manifest.height });
    if (accumFormat !== "auto") assert.equal(info.accumFormat, accumFormat);
    assert.equal(info.tileFailures.length, 0, "no tile may fail");
    assert.equal(info.checksumFailures.length, 0);
    c.numbers({
      accumFormat: info.accumFormat,
      adapter: (info.adapter.description || info.adapter.renderer || info.adapter.vendor || "?").replace(/\s+/g, "_").slice(0, 60),
      tiles: info.manifestSummary.tiles,
      loadMs: Math.round(info.loadMs),
      decodeMs: Math.round(info.decodeMs),
      gpuMB: +(info.gpuBytesEstimate / 1048576).toFixed(1),
    });
  });

  for (const set of SETS) {
    await t.test(`${label}: ${set} weights vs numpy`, async (c) => {
      assert.ok(page && info, "engine did not start");
      const weights = ref.json(`weights_${set}.json`);
      await setWeights(page, weights);
      const got = await readAccumulation(page);
      assert.equal(got.width, manifest.width);
      assert.equal(got.height, manifest.height);
      const want = ref.f32(`acc_${set}.f32`);
      const e = relativeError(got.data, want, GATE.floor);
      readbacks.set(`${backend}/${info.accumFormat}/${set}`, got.data);
      c.numbers({ meanRel: e.meanRel, maxRel: e.maxRel, valuesAbove1e3: e.count, of: want.length, maxAbsBelow: e.maxAbsBelow });
      assert.ok(e.count > 0, "the reference has no value above the floor: nothing was compared");
      expectBelow(e.meanRel, GATE.meanRel, "mean relative error");
      expectBelow(e.maxRel, GATE.maxRel, "max relative error");
      // Not part of the spec gate (it only covers values above 1e-3): below the floor the same relative bound
      // taken at the floor must hold as an absolute error.
      expectBelow(e.maxAbsBelow, GATE.maxRel * GATE.floor, "max absolute error on values below 1e-3");
    });
  }

  await t.test(`${label}: no errors in the page`, async () => {
    assert.ok(page, "engine did not start");
    const i = await getInfo(page);
    assert.equal(i.lastError, null, i.lastError && i.lastError.message);
    assert.deepEqual(page.problems, []);
    await browser.closePage(page);
  });
}

for (const backend of BACKENDS) await runBackend(backend, "auto");
for (const backend of BACKENDS) await runBackend(backend, "rgba16float");

await t.test("WebGPU and WebGL2 accumulate the same picture", async (c) => {
  const numbers = {};
  let compared = 0;
  for (const format of ["rgba32float", "rgba16float"]) {
    let worst = 0;
    for (const set of SETS) {
      const a = readbacks.get(`webgpu/${format}/${set}`);
      const b = readbacks.get(`webgl2/${format}/${set}`);
      if (!a || !b) continue;
      compared++;
      const want = ref.f32(`acc_${set}.f32`);
      // difference between the backends, relative to the reference value (floor as in the gate)
      let max = 0;
      for (let i = 0; i < a.length; i++) {
        const d = Math.abs(a[i] - b[i]) / Math.max(want[i], GATE.floor);
        if (d > max) max = d;
      }
      worst = Math.max(worst, max);
      numbers[`${format === "rgba32float" ? "f32" : "f16"}_${set}_differing`] = maxDifference(a, b).differing;
    }
    numbers[`${format === "rgba32float" ? "f32" : "f16"}_maxRelDiff`] = worst;
    // Same arithmetic in both shaders: what is left is the GPU's own rounding of the weighted sums.
    expectBelow(worst, format === "rgba32float" ? 1e-5 : GATE.maxRel, `backends differ (${format})`);
  }
  c.numbers(numbers);
  assert.ok(compared > 0, "no pair of readbacks with the same target format to compare");
});

await t.test("weights: missing ids are zero, numbers equal grey triples, Map input, unknown ids", async (c) => {
  if (!browser) browser = await openBrowser();
  const page = await browser.openHarness({ viewport: { width: 640, height: 400 } });
  await createEngine(page, { css: [320, 200], engine: { backend: "auto", tier: TEST_TIER } });
  await setTier(page, TEST_TIER);
  const ids = manifest.emitters.filter((e) => e.tiles.length).map((e) => e.id);
  const pick = [ids[0], ids[Math.floor(ids.length / 2)], ids[ids.length - 1]];
  const result = await page.evaluate(async (pick) => {
    const e = window.harness.engine;
    const read = async () => (await e.readAccumulation()).data;
    const same = (a, b) => {
      let max = 0;
      for (let i = 0; i < a.length; i++) max = Math.max(max, Math.abs(a[i] - b[i]));
      return max;
    };
    const sum = (a) => a.reduce((s, v) => s + v, 0);
    e.setWeights({});
    const empty = await read();
    e.setWeights({ [pick[0]]: 0.5, [pick[1]]: 0.25, [pick[2]]: 2 });
    const scalar = await read();
    e.setWeights({ [pick[0]]: [0.5, 0.5, 0.5], [pick[1]]: [0.25, 0.25, 0.25], [pick[2]]: [2, 2, 2] });
    const triple = await read();
    e.setWeights(new Map([[pick[0], 0.5], [pick[1], [0.25, 0.25, 0.25]], [pick[2], 2]]));
    const map = await read();
    e.setWeights({ [pick[0]]: 0.5, [pick[1]]: 0.25, [pick[2]]: 2, "no.such.emitter": 1, [pick[1] + ".x"]: [1, 1, 1] });
    const unknown = await read();
    e.setWeights({ [pick[0]]: 0.5, [pick[1]]: 0.25, [pick[2]]: 2, [pick[0] + "?"]: NaN });
    const nan = await read();
    // linearity: doubling every weight doubles the buffer (exactly: powers of two)
    e.setWeights({ [pick[0]]: 1, [pick[1]]: 0.5, [pick[2]]: 4 });
    const doubled = await read();
    let lin = 0;
    for (let i = 0; i < scalar.length; i++) lin = Math.max(lin, Math.abs(doubled[i] - 2 * scalar[i]));
    return {
      emptySum: sum(empty),
      scalarSum: sum(scalar),
      tripleDiff: same(scalar, triple),
      mapDiff: same(scalar, map),
      unknownDiff: same(scalar, unknown),
      nanDiff: same(scalar, nan),
      doubledDiff: lin,
      unknownIds: e.info.unknownWeightIds,
      accumFormat: e.info.accumFormat,
    };
  }, pick);
  c.numbers({ emptySum: result.emptySum, scalarSum: result.scalarSum, tripleDiff: result.tripleDiff, mapDiff: result.mapDiff, unknownDiff: result.unknownDiff, doubledDiff: result.doubledDiff });
  assert.equal(result.emptySum, 0, "no weights: the accumulation buffer is zero");
  assert.ok(result.scalarSum > 0);
  assert.equal(result.tripleDiff, 0);
  assert.equal(result.mapDiff, 0);
  assert.equal(result.unknownDiff, 0, "unknown ids must not change the picture");
  assert.equal(result.nanDiff, 0, "a non-finite weight counts as zero");
  // Scaling by two is exact in binary floating point (outside the subnormal range of a 16-bit target).
  if (result.accumFormat === "rgba32float") assert.equal(result.doubledDiff, 0, "the sum is linear in the weights");
  else expectBelow(result.doubledDiff, 1e-6, "linearity on a 16-bit target");
  assert.ok(result.unknownIds.includes("no.such.emitter"), "unknown ids are listed in engine.info.unknownWeightIds");
  assert.deepEqual(page.problems, []);
  await browser.closePage(page);
});

if (browser) await browser.close();
await t.done();
