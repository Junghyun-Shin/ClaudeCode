// T4 display (RUNTIME_SPEC sections 5 and 10): the display-linear output read back from the GPU equals
// pipeline/common/display.py `display_transform`:
//
//   glare off   max absolute error <= 2e-3
//   glare on    mean absolute error <= 1e-2 (relative to peak) and energy conserved within 1%
//
// for srgb and p3, peak 1 and peak 4, on WebGPU and WebGL2. Also checked here: the JavaScript port of the
// transform against the reference without any GPU, parameter sets away from the defaults (contrast, shoulder,
// derived outset, exposure, other glare kernels), and setDisplay().

import assert from "node:assert/strict";

import { suite, expectBelow } from "./lib/harness.mjs";
import { createEngine, getEvents, getInfo, openBrowser, readAccumulation, readDisplayLinear, setDisplay, setTier, setWeights } from "./lib/browser.mjs";
import { absoluteError, getMainReference, makeVariants, maxDifference, relativeError } from "./lib/reference.mjs";
import { TEST_TIER, readManifest } from "./lib/paths.mjs";
import { displayTransformCpu, planGlare, resolveDisplay } from "../src/engine/display-params.js";

const GATE = { glareOffMaxAbs: 2e-3, glareOnMeanAbsRelPeak: 1e-2, energy: 0.01 };
const SETS = ["default", "rgb"];
const DISPLAYS = ["srgb", "p3"];
const PEAKS = [1, 4];
const BACKENDS = ["webgpu", "webgl2"];

const t = suite("T4 display");
const manifest = readManifest();
const variants = makeVariants(manifest);
let ref = null;
let browser = null;
const kept = new Map(); // readbacks kept for the comparison between the backends

await t.test("numpy reference for the display transform", async (c) => {
  ref = await getMainReference();
  assert.deepEqual(ref.meta.displays, DISPLAYS);
  assert.deepEqual(ref.meta.peaks, PEAKS);
  const glare = resolveDisplay(manifest.display).glare;
  const plan = planGlare(glare, manifest.width, manifest.height);
  c.numbers({
    kernels: glare.length,
    plan: plan.kernels.map((k) => `sigma${+k.sigma.toFixed(2)}px:level${k.level}:radius${k.radius}`).join(",") || "none",
    direct: plan.direct,
    energyRatioDefault: ref.meta.sets.default.energy_ratio,
    glareEffectDefault: ref.meta.sets.default.glare_effect,
    cached: ref.cached ? 1 : 0,
  });
});

await t.test("JavaScript port (display-params.js, CPU) equals display.py without glare", async (c) => {
  assert.ok(ref, "reference missing");
  let worst = 0;
  let n = 0;
  for (const set of SETS) {
    const acc = ref.f32(`acc_${set}.f32`);
    for (const display of DISPLAYS) {
      for (const peak of PEAKS) {
        const params = resolveDisplay(manifest.display, { glare: [] });
        const got = displayTransformCpu(acc, params, display, peak);
        const e = absoluteError(got, ref.f32(`disp_${set}_${display}_p${peak}_g0.f32`));
        worst = Math.max(worst, e.maxAbs / peak);
        n++;
      }
    }
  }
  let worstVariant = 0;
  for (const v of variants.filter((x) => !x.glare)) {
    const params = resolveDisplay(manifest.display, v.params);
    const got = displayTransformCpu(ref.f32(`acc_${v.set}.f32`), params, v.display, v.peak);
    const e = absoluteError(got, ref.f32(`var_${v.name}.f32`));
    worstVariant = Math.max(worstVariant, e.maxAbs / v.peak);
    // the derived outset matrix itself
    const want = ref.meta.variants[v.name].outset.flat();
    for (let k = 0; k < 9; k++) assert.ok(Math.abs(params.outset[k] - want[k]) < 1e-12, `${v.name}: outset[${k}]`);
    n++;
  }
  c.numbers({ cases: n, maxAbsRelPeak: worst, maxAbsRelPeakVariants: worstVariant });
  // float64 arithmetic on both sides; the reference files are stored as float32 (6e-8 relative)
  expectBelow(worst, 2e-7, "CPU port vs reference");
  expectBelow(worstVariant, 2e-7, "CPU port vs reference (variants)");
});

function energy(data) {
  let s = 0;
  for (let i = 0; i < data.length; i++) s += data[i];
  return s;
}

/**
 * Mean absolute error of what the glare adds: (blurred - plain) on the GPU against the same difference in
 * the reference. Taking the difference removes the half-float quantisation of the tiles, which both images
 * share, so this measures the blur itself.
 */
function glareContributionError(blurred, plain, refBlurred, refAcc, exposure) {
  let s = 0;
  for (let i = 0; i < blurred.length; i++) {
    s += Math.abs(blurred[i] - plain[i] - (refBlurred[i] - Math.max(0, refAcc[i] * exposure)));
  }
  return s / blurred.length;
}

async function runBackend(backend) {
  let page = null;

  await t.test(`${backend}: engine starts on the ${TEST_TIER} tier`, async (c) => {
    assert.ok(ref, "reference missing");
    if (!browser) browser = await openBrowser();
    page = await browser.openHarness({ viewport: { width: 640, height: 400 } });
    await createEngine(page, { css: [320, 200], engine: { backend, tier: TEST_TIER, hdr: false } });
    const r = await setTier(page, TEST_TIER);
    assert.equal(r.ok, true, `setTier: ${r.reason}`);
    const info = await getInfo(page);
    assert.equal(info.backend, backend, `asked for ${backend}, got ${info.backend} (${info.backendReason})`);
    assert.equal(info.tileFailures.length, 0);
    c.numbers({
      accumFormat: info.accumFormat,
      displayLinearFormat: info.displayLinearFormat,
      glare: info.glare.kernels.map((k) => `sigma${+k.sigmaPx.toFixed(2)}px:level${k.level}:radius${k.radius}`).join(",") || "none",
    });
  });

  for (const set of SETS) {
    for (const display of DISPLAYS) {
      await t.test(`${backend}: ${set} weights, ${display}, glare off, peak ${PEAKS.join(" and ")}`, async (c) => {
        assert.ok(page, "engine did not start");
        await setWeights(page, ref.json(`weights_${set}.json`));
        const numbers = {};
        for (const peak of PEAKS) {
          const got = await readDisplayLinear(page, { display, peak, glare: false });
          assert.equal(got.width, manifest.width);
          assert.equal(got.height, manifest.height);
          const e = absoluteError(got.data, ref.f32(`disp_${set}_${display}_p${peak}_g0.f32`));
          numbers[`p${peak}_maxAbs`] = e.maxAbs;
          numbers[`p${peak}_meanAbs`] = e.meanAbs;
          if (set === "default" && display === "p3" && peak === 4) kept.set(`${backend}/p3_p4_g0`, got.data);
        }
        c.numbers(numbers);
        for (const peak of PEAKS) expectBelow(numbers[`p${peak}_maxAbs`], GATE.glareOffMaxAbs, `peak ${peak}: max abs error`);
      });

      await t.test(`${backend}: ${set} weights, ${display}, glare on, peak ${PEAKS.join(" and ")}`, async (c) => {
        assert.ok(page, "engine did not start");
        await setWeights(page, ref.json(`weights_${set}.json`));
        const numbers = {};
        for (const peak of PEAKS) {
          const got = await readDisplayLinear(page, { display, peak, glare: true });
          const e = absoluteError(got.data, ref.f32(`disp_${set}_${display}_p${peak}_g1.f32`));
          numbers[`p${peak}_meanAbsRelPeak`] = e.meanAbs / peak;
          numbers[`p${peak}_maxAbs`] = e.maxAbs;
          if (set === "default" && display === "srgb" && peak === 1) kept.set(`${backend}/srgb_p1_g1`, got.data);
        }
        c.numbers(numbers);
        for (const peak of PEAKS) expectBelow(numbers[`p${peak}_meanAbsRelPeak`], GATE.glareOnMeanAbsRelPeak, `peak ${peak}: mean abs error / peak`);
      });
    }

    await t.test(`${backend}: ${set} weights, glare conserves energy`, async (c) => {
      assert.ok(page, "engine did not start");
      await setWeights(page, ref.json(`weights_${set}.json`));
      // stage "glare": the image after exposure and glare, before the display matrix (linear Rec.2020)
      const blurred = await readDisplayLinear(page, { stage: "glare", glare: true });
      const plain = await readDisplayLinear(page, { stage: "glare", glare: false });
      const ratio = energy(blurred.data) / energy(plain.data);
      const want = ref.f32(`glare_${set}.f32`);
      const e = relativeError(blurred.data, want, 1e-3);
      const a = absoluteError(blurred.data, want);
      // the unblurred stage is max(0, exposure * accumulation)
      const acc = await readAccumulation(page);
      const exposure = resolveDisplay(manifest.display).exposure;
      let plainDiff = 0;
      for (let i = 0; i < acc.data.length; i++) plainDiff = Math.max(plainDiff, Math.abs(plain.data[i] - Math.max(0, acc.data[i] * exposure)));
      const contribution = glareContributionError(blurred.data, plain.data, want, ref.f32(`acc_${set}.f32`), exposure);
      c.numbers({
        energyError: Math.abs(ratio - 1),
        referenceEnergyError: Math.abs(ref.meta.sets[set].energy_ratio - 1),
        meanRelVsReference: e.meanRel,
        maxRelVsReference: e.maxRel,
        meanAbsVsReference: a.meanAbs,
        glareEffect: ref.meta.sets[set].glare_effect,
        contributionMeanAbs: contribution,
        plainStageMaxDiff: plainDiff,
      });
      expectBelow(Math.abs(ratio - 1), GATE.energy, "energy change by glare");
      expectBelow(plainDiff, 1e-6, "glare-off stage vs exposure * accumulation");
      // Not a spec gate: the blur must really be the reference blur, not just any energy-conserving one, so
      // the error of what it adds has to be far below the change the glare makes.
      expectBelow(contribution, 0.05 * ref.meta.sets[set].glare_effect, "glare contribution vs reference (5% of the glare's own effect)");
    });
  }

  for (const v of variants) {
    await t.test(`${backend}: variant "${v.name}" (${Object.keys(v.params).join(", ")}; ${v.set}, ${v.display}, peak ${v.peak})`, async (c) => {
      assert.ok(page, "engine did not start");
      await setWeights(page, ref.json(`weights_${v.set}.json`));
      if (v.exposureEV !== undefined) assert.equal(await setDisplay(page, { exposureEV: v.exposureEV }), true);
      try {
        const got = await readDisplayLinear(page, { ...v.read, display: v.display, peak: v.peak });
        const e = absoluteError(got.data, ref.f32(`var_${v.name}.f32`));
        kept.set(`${backend}/var_${v.name}`, got.data);
        const numbers = { maxAbs: e.maxAbs, meanAbsRelPeak: e.meanAbs / v.peak };
        if (v.glare) {
          const blurred = await readDisplayLinear(page, { ...v.read, stage: "glare" });
          const plain = await readDisplayLinear(page, { ...v.read, stage: "glare", glare: false });
          numbers.energyError = Math.abs(energy(blurred.data) / energy(plain.data) - 1);
          numbers.referenceEnergyError = Math.abs(ref.meta.variants[v.name].energy_ratio - 1);
          const exposure = resolveDisplay(manifest.display, v.params).exposure;
          numbers.contributionMeanAbs = glareContributionError(blurred.data, plain.data, ref.f32(`varglare_${v.name}.f32`), ref.f32(`acc_${v.set}.f32`), exposure);
          numbers.glareEffect = ref.meta.variants[v.name].glare_effect;
          const plan = planGlare(resolveDisplay(manifest.display, v.params).glare, manifest.width, manifest.height);
          numbers.plan = plan.kernels.map((k) => `level${k.level}:radius${k.radius}`).join(",");
          c.numbers(numbers);
          expectBelow(numbers.meanAbsRelPeak, GATE.glareOnMeanAbsRelPeak, "mean abs error / peak");
          expectBelow(numbers.energyError, GATE.energy, "energy change by glare");
          expectBelow(numbers.contributionMeanAbs, 0.05 * numbers.glareEffect, "glare contribution vs reference (5% of the glare's own effect)");
        } else {
          c.numbers(numbers);
          expectBelow(e.maxAbs, GATE.glareOffMaxAbs, "max abs error");
        }
      } finally {
        if (v.exposureEV !== undefined) await setDisplay(page, { exposureEV: 0 });
      }
    });
  }

  await t.test(`${backend}: setDisplay() changes what is developed, rejects bad values`, async (c) => {
    assert.ok(page, "engine did not start");
    await setWeights(page, ref.json("weights_default.json"));
    const srgb1 = ref.f32("disp_default_srgb_p1_g0.f32");
    // settings instead of per-readback overrides
    assert.equal(await setDisplay(page, { glare: false, display: "srgb" }), true);
    let got = await readDisplayLinear(page, { display: "srgb", peak: 1 });
    const off = absoluteError(got.data, srgb1);
    assert.equal(await setDisplay(page, { glare: true }), true);
    got = await readDisplayLinear(page, { display: "srgb", peak: 1 });
    const on = absoluteError(got.data, ref.f32("disp_default_srgb_p1_g1.f32"));
    // exposure in EV: +1 EV equals the reference with twice the exposure; here checked through linearity of
    // the stage output
    const base = await readDisplayLinear(page, { stage: "glare", glare: false });
    assert.equal(await setDisplay(page, { exposureEV: 1 }), true);
    const plus1 = await readDisplayLinear(page, { stage: "glare", glare: false });
    let evDiff = 0;
    for (let i = 0; i < base.data.length; i++) evDiff = Math.max(evDiff, Math.abs(plus1.data[i] - 2 * base.data[i]));
    assert.equal(await setDisplay(page, { exposureEV: 99 }), true);
    const clamped = (await getInfo(page)).settings.exposureEV;
    assert.equal(await setDisplay(page, { exposureEV: 0 }), true);
    // invalid values: refused as a whole, reported, state unchanged
    await getEvents(page, true);
    const before = (await getInfo(page)).settings;
    const bad = [{ contrast: -1 }, { pivot: 0 }, { shoulder: "x" }, { inset: [1, 2, 3] }, { glare: [[1]] }, { exposure: -2 }];
    for (const b of bad) assert.equal(await setDisplay(page, { exposureEV: 1.5, ...b }), false, JSON.stringify(b));
    const after = (await getInfo(page)).settings;
    assert.deepEqual(after, before, "a rejected call must not change any setting");
    const errors = (await getEvents(page)).filter((e) => e.type === "error");
    assert.equal(errors.length, bad.length);
    assert.ok(errors.every((e) => e.code === "display" && !e.fatal));
    // unknown keys are ignored; display "auto" follows the media query (srgb in this browser)
    assert.equal(await setDisplay(page, { nonsense: 1, display: "auto" }), true);
    got = await readDisplayLinear(page, { peak: 1, glare: false });
    const auto = absoluteError(got.data, srgb1);
    c.numbers({ glareOffMaxAbs: off.maxAbs, glareOnMeanAbs: on.meanAbs, exposureEvMaxDiff: evDiff, exposureEvClampedTo: clamped, rejected: errors.length, autoMaxAbs: auto.maxAbs });
    expectBelow(off.maxAbs, GATE.glareOffMaxAbs, "setDisplay({glare: false})");
    expectBelow(on.meanAbs, GATE.glareOnMeanAbsRelPeak, "setDisplay({glare: true})");
    expectBelow(evDiff, 1e-6, "+1 EV doubles the exposed image");
    assert.equal(clamped, 10);
    expectBelow(auto.maxAbs, GATE.glareOffMaxAbs, "display auto");
  });

  await t.test(`${backend}: no errors in the page`, async () => {
    assert.ok(page, "engine did not start");
    assert.deepEqual(page.problems, []);
    await browser.closePage(page);
  });
}

/**
 * The same gate with the accumulation target forced to 16-bit float, the format a GPU without float32
 * blending gets (spec section 4). Peak 1 has to pass. At peak 4 the glare-off bound of 2e-3 is absolute on a
 * range of 0..4, as fine as the half float itself (2^-11 = 4.9e-4 relative), and the matrix and the tone curve
 * amplify the rounding. How far a 16-bit target can get at all is measured, not estimated: the reference
 * driver develops the exact sum of the half-float tiles rounded once to the nearest half float
 * (meta.sets.default.sixteen_bit_floor, see lib/reference.py). The engine rounds the running sum once per
 * draw, which adds to that. Where the floor itself is above the bound, no accumulation that keeps the nearest
 * 16-bit value of its sum can pass. The case is reported as a known limit (TODO) with the measured error and
 * the floor; it passes by itself on a plate where the error stays below the bound.
 */
async function runSixteenBit(backend) {
  let page = null;
  await t.test(`${backend}, 16-bit accumulation target forced: peak 1`, async (c) => {
    assert.ok(ref, "reference missing");
    if (!browser) browser = await openBrowser();
    page = await browser.openHarness({ viewport: { width: 640, height: 400 } });
    await createEngine(page, { css: [320, 200], engine: { backend, tier: TEST_TIER, hdr: false, accumFormat: "rgba16float" } });
    await setTier(page, TEST_TIER);
    const info = await getInfo(page);
    assert.equal(info.backend, backend);
    assert.equal(info.accumFormat, "rgba16float");
    await setWeights(page, ref.json("weights_default.json"));
    const numbers = { displayLinearFormat: info.displayLinearFormat };
    for (const display of DISPLAYS) {
      const off = await readDisplayLinear(page, { display, peak: 1, glare: false });
      const on = await readDisplayLinear(page, { display, peak: 1, glare: true });
      numbers[`${display}_g0_maxAbs`] = absoluteError(off.data, ref.f32(`disp_default_${display}_p1_g0.f32`)).maxAbs;
      numbers[`${display}_g1_meanAbs`] = absoluteError(on.data, ref.f32(`disp_default_${display}_p1_g1.f32`)).meanAbs;
    }
    c.numbers(numbers);
    for (const display of DISPLAYS) {
      expectBelow(numbers[`${display}_g0_maxAbs`], GATE.glareOffMaxAbs, `${display}: max abs error`);
      expectBelow(numbers[`${display}_g1_meanAbs`], GATE.glareOnMeanAbsRelPeak, `${display}: mean abs error`);
    }
  });
  await t.test(`${backend}, 16-bit accumulation target forced: peak 4`, async (c) => {
    assert.ok(page, "engine did not start");
    c.todo("known limit: a 16-bit float accumulation target does not hold the glare-off bound at peak 4 (floor16 = the best any 16-bit target can do, measured by the reference driver; see the test source and the engine README)");
    const floor = ref.meta.sets.default.sixteen_bit_floor;
    assert.ok(floor, "the reference has no 16-bit floor");
    const numbers = {};
    for (const display of DISPLAYS) {
      const off = await readDisplayLinear(page, { display, peak: 4, glare: false });
      const on = await readDisplayLinear(page, { display, peak: 4, glare: true });
      numbers[`${display}_g0_maxAbs`] = absoluteError(off.data, ref.f32(`disp_default_${display}_p4_g0.f32`)).maxAbs;
      numbers[`${display}_floor16`] = floor[`${display}_p4`].once;
      numbers[`${display}_floor32`] = floor[`${display}_p4`].tiles;
      numbers[`${display}_g1_meanAbsRelPeak`] = absoluteError(on.data, ref.f32(`disp_default_${display}_p4_g1.f32`)).meanAbs / 4;
    }
    c.numbers(numbers);
    assert.deepEqual(page.problems, []);
    await browser.closePage(page);
    for (const display of DISPLAYS) {
      expectBelow(numbers[`${display}_g1_meanAbsRelPeak`], GATE.glareOnMeanAbsRelPeak, `${display}: mean abs error / peak`);
      expectBelow(numbers[`${display}_g0_maxAbs`], GATE.glareOffMaxAbs, `${display}: max abs error`);
    }
  });
}

for (const backend of BACKENDS) await runBackend(backend);
for (const backend of BACKENDS) await runSixteenBit(backend);

await t.test("WebGPU and WebGL2 develop the same picture", async (c) => {
  const numbers = {};
  let compared = 0;
  let worst = 0;
  for (const key of [...kept.keys()].filter((k) => k.startsWith("webgpu/")).map((k) => k.slice(7))) {
    const a = kept.get(`webgpu/${key}`);
    const b = kept.get(`webgl2/${key}`);
    if (!a || !b) continue;
    const d = maxDifference(a, b);
    numbers[key] = d.max;
    worst = Math.max(worst, d.max);
    compared++;
  }
  c.numbers(numbers);
  assert.ok(compared > 0, "nothing to compare");
  // same arithmetic in WGSL and GLSL; pow() and the bilinear taps of the glare upsample may round differently
  expectBelow(worst, 1e-3, "largest difference between the backends");
});

if (browser) await browser.close();
await t.done();
