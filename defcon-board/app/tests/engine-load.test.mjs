// Plate loading (RUNTIME_SPEC sections 3 and 4): tier choice, progressive loading with an atomic swap, load
// order, progress reports, freeing the old tier, and what happens when things go wrong (damaged tiles, missing
// files, a failing or slow network, no workers, no DecompressionStream, no WebGPU, broken plates).
//
// These tests use a small three-tier plate written with the pipeline's own plate writer (lib/fixture.py), so
// that every tier loads in well under a second on a software GPU. The pictures are compared with the numpy
// reference of that plate.

import assert from "node:assert/strict";
import path from "node:path";

import { suite, expectBelow } from "./lib/harness.mjs";
import {
  createEngine,
  getEvents,
  getInfo,
  openBrowser,
  readAccumulation,
  readDisplayLinear,
  sample,
  setTier,
  setWeights,
  waitTierShown,
} from "./lib/browser.mjs";
import { absoluteError, getReference, relativeError } from "./lib/reference.mjs";
import { FIXTURE_MOUNT, FIXTURE_PLATES_URL, fixtureWeights, getFixture } from "./lib/fixture.mjs";

const GATE = { meanRel: 5e-4, maxRel: 3e-3, floor: 1e-3 }; // the accumulation gate of T3
const BACKENDS = ["webgpu", "webgl2"];
const FX = fixtureWeights();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// DEFCON_LOAD_ONLY=<text>[,<text>]: run only the cases whose title contains one of the texts (the first case,
// which makes the test plate and opens the browser, always runs).
const ONLY = (process.env.DEFCON_LOAD_ONLY || "").split(",").map((s) => s.trim()).filter(Boolean);
const all = suite("Loading, tiers and failures");
const t = {
  test: (title, fn) => (!ONLY.length || title.startsWith("test plate") || ONLY.some((s) => title.includes(s)) ? all.test(title, fn) : Promise.resolve(true)),
  done: () => all.done(),
};
let fixture = null;
let browser = null;
const refs = {}; // tier -> reference
const tierNames = [];

/** URL path of a file of the mounted test plate. */
const urlPath = (tier, file) => `/__mount/${FIXTURE_MOUNT}/${tier}/${file}`;
/** Tiles in manifest order with their emitter. */
const flatTiles = (man) => man.emitters.flatMap((e) => e.tiles.map((tile) => ({ emitter: e, file: tile.file, rect: tile.rect, size: tile.size, bytes: tile.bytes })));
/** Load class of an emitter (spec section 4): room.* and label, sign, level.*, lit ones, the rest. */
function loadClassOf(e, weights) {
  if (e.id.startsWith("room.") || e.id === "label") return 0;
  if (e.id === "sign") return 1;
  if (e.id.startsWith("level.")) return 2;
  const w = weights[e.id];
  const lit = w !== undefined && (Array.isArray(w) ? w.some((v) => v !== 0) : w !== 0);
  return lit ? 3 : 4;
}
const pngRequests = (log, tier) => log.filter((r) => r.path.startsWith(urlPath(tier, "")) && r.path.endsWith(".png")).map((r) => r.path.slice(urlPath(tier, "").length));

async function open(o = {}) {
  return browser.openHarness({ viewport: { width: 640, height: 400 }, ...o });
}
function make(page, engine, css = [320, 200]) {
  return createEngine(page, { css, engine: { platesUrl: FIXTURE_PLATES_URL, hdr: false, weights: FX, ...engine } });
}
async function accError(page, tier, set) {
  const got = await readAccumulation(page);
  const man = fixture.manifest(tier);
  assert.deepEqual([got.width, got.height], [man.width, man.height], "size of the accumulation");
  return relativeError(got.data, refs[tier].f32(`acc_${set}.f32`), GATE.floor);
}
function expectAcc(e, what) {
  expectBelow(e.meanRel, GATE.meanRel, `${what}: mean relative error`);
  expectBelow(e.maxRel, GATE.maxRel, `${what}: max relative error`);
}
const errorsOf = (events) => events.filter((e) => e.type === "error");

await t.test("test plate and its numpy reference", async (c) => {
  fixture = await getFixture();
  for (const { tier } of fixture.tiers) tierNames.push(tier);
  const small = fixture.manifest(tierNames[0]);
  const tiles = flatTiles(small);
  const a = small.emitters.find((e) => e.id === "led.0.a");
  const noA = { ...FX };
  delete noA["led.0.a"];
  const noLevel2 = { ...FX };
  delete noLevel2["level.2"];
  for (const tier of tierNames) {
    const man = fixture.manifest(tier);
    const ea = man.emitters.find((e) => e.id === "led.0.a");
    const level2 = man.emitters.find((e) => e.id === "level.2");
    const sets = { fx: FX, default: "default" };
    if (tier === tierNames[0]) {
      sets.noA = { weights: noA, acc_only: true };
      // an emitter that lost one tile is not shown at all (not in part)
      assert.ok(ea.tiles.length >= 2 && level2.tiles.length >= 2, "the test needs emitters with a near and a far tile");
      sets.noLevel2 = { weights: noLevel2, acc_only: true };
      sets.skipNearA = { weights: FX, skip_tiles: [ea.tiles[0].file], acc_only: true };
    }
    refs[tier] = await getReference({ sets, displays: ["srgb"], peaks: [1], glare: true }, fixture.tierDir(tier));
  }
  browser = await openBrowser({ mounts: { [FIXTURE_MOUNT]: fixture.dir } });
  c.numbers({
    tiers: fixture.tiers.map((x) => `${x.tier}:${x.width}x${x.height}`).join(" "),
    emitters: small.emitters.length,
    tiles: tiles.length,
    emittersWithoutTiles: small.emitters.filter((e) => !e.tiles.length).length,
    scaledTiles: tiles.filter((x) => x.rect[2] !== x.size[0] || x.rect[3] !== x.size[1]).length,
    ledATiles: a.tiles.length,
  });
});

// ------------------------------------------------------------------------------------------------------------

async function runBackend(backend) {
  const [S, M, L] = [tierNames[0], tierNames[1], tierNames[tierNames.length - 1]];
  let gpuSmallOnly = 0;

  await t.test(`${backend}: every kind of tile of the test plate adds up to the numpy reference`, async (c) => {
    const page = await open();
    try {
      const numbers = {};
      for (const tier of tierNames) {
        await make(page, { backend, tier });
        const r = await setTier(page, tier);
        assert.equal(r.ok, true, r.reason);
        const info = await getInfo(page);
        assert.equal(info.backend, backend);
        assert.equal(info.tier, tier);
        assert.equal(info.tileFailures.length, 0);
        const e = await accError(page, tier, "fx");
        const on = await readDisplayLinear(page);
        const off = await readDisplayLinear(page, { glare: false });
        numbers[`${tier}_meanRel`] = e.meanRel;
        numbers[`${tier}_maxRel`] = e.maxRel;
        numbers[`${tier}_glareOffMaxAbs`] = absoluteError(off.data, refs[tier].f32("disp_fx_srgb_p1_g0.f32")).maxAbs;
        numbers[`${tier}_glareOnMeanAbs`] = absoluteError(on.data, refs[tier].f32("disp_fx_srgb_p1_g1.f32")).meanAbs;
        if (tier === S) gpuSmallOnly = info.gpuBytesEstimate;
      }
      c.numbers(numbers);
      for (const tier of tierNames) {
        expectBelow(numbers[`${tier}_meanRel`], GATE.meanRel, `${tier}: mean relative error`);
        expectBelow(numbers[`${tier}_maxRel`], GATE.maxRel, `${tier}: max relative error`);
        expectBelow(numbers[`${tier}_glareOffMaxAbs`], 2e-3, `${tier}: display, glare off, max abs error`);
        expectBelow(numbers[`${tier}_glareOnMeanAbs`], 1e-2, `${tier}: display, glare on, mean abs error`);
      }
      assert.deepEqual(page.problems, []);
    } finally {
      await browser.closePage(page);
    }
  });

  await t.test(`${backend}: progressive loading, atomic swap, progress reports, old tier freed`, async (c) => {
    // slow the large tier down so that the upgrade can be watched
    browser.setIntercept((ctx) => (ctx.path.startsWith(urlPath(L, "")) && ctx.path.endsWith(".png") ? { delayMs: 70 } : null));
    const page = await open();
    try {
      await make(page, { backend, tier: L });
      const seen = { partialSmall: 0, small: 0, smallWhileLoading: 0, large: 0 };
      let worstSmall = 0;
      let worstLarge = 0;
      let gpuPeak = 0;
      const t0 = Date.now();
      for (;;) {
        const s = await sample(page);
        gpuPeak = Math.max(gpuPeak, s.info.gpuBytesEstimate);
        if (s.acc) {
          const tier = s.acc.width === fixture.manifest(L).width ? L : S;
          assert.equal(s.acc.width, fixture.manifest(tier).width, "an accumulation of an unexpected size");
          if (tier === S && !s.info.tierComplete) {
            seen.partialSmall++; // the first tier appears progressively; nothing to compare yet
          } else {
            // from here on the picture is whole: the complete small tier, or the complete large tier
            const e = relativeError(s.acc.data, refs[tier].f32("acc_fx.f32"), GATE.floor);
            if (tier === S) {
              seen.small++;
              if (s.info.loading && s.info.loading.tier === L) seen.smallWhileLoading++;
              worstSmall = Math.max(worstSmall, e.maxRel);
            } else {
              seen.large++;
              worstLarge = Math.max(worstLarge, e.maxRel);
            }
          }
        }
        if (s.info.tier === L && s.info.tierComplete && !s.info.loading) break;
        assert.ok(Date.now() - t0 < 60000, "the upgrade did not finish");
        await sleep(10);
      }
      const r = await setTier(page, L);
      assert.deepEqual([r.tier, r.ok], [L, true]);
      const events = await getEvents(page);
      // tier reports: the small one first (not final), then the large one (final)
      const tiers = events.filter((e) => e.type === "tier");
      assert.deepEqual(tiers.map((e) => [e.tier, e.final, e.target]), [[S, false, L], [L, true, L]]);
      // progress reports: per tier monotonic, never beyond the total, total = bytes of the tier's tiles, last one done
      const progress = events.filter((e) => e.type === "progress");
      const numbers = { ...seen, worstSmallMaxRel: worstSmall, worstLargeMaxRel: worstLarge };
      for (const tier of [S, L]) {
        const list = progress.filter((p) => p.tier === tier);
        const total = flatTiles(fixture.manifest(tier)).reduce((n, x) => n + x.bytes, 0);
        assert.ok(list.length >= 2, `${tier}: only ${list.length} progress reports`);
        let last = -1;
        for (const p of list) {
          assert.equal(p.total, total, `${tier}: total bytes`);
          assert.ok(p.loaded >= last, `${tier}: progress went backwards (${last} -> ${p.loaded})`);
          assert.ok(p.loaded <= p.total && p.fraction >= 0 && p.fraction <= 1, `${tier}: progress out of range`);
          assert.equal(p.target, L);
          last = p.loaded;
        }
        const end = list[list.length - 1];
        assert.deepEqual([end.loaded, end.fraction, end.done, end.tilesDone, end.failed], [total, 1, true, end.tilesTotal, 0], `${tier}: last progress report`);
        assert.equal(end.final, tier === L, `${tier}: final flag`);
        assert.ok(list.filter((p) => !p.done).every((p) => p.background === (tier === L)), `${tier}: background flag`);
        numbers[`${tier}_reports`] = list.length;
        numbers[`${tier}_bytes`] = total;
      }
      // the small tier's reports all come before the large tier's
      assert.ok(progress.findIndex((p) => p.tier === L) > progress.map((p) => p.tier).lastIndexOf(S), "progress of the two tiers is interleaved");
      // freeing: with only the large tier left the GPU holds less than during the swap, going back to the
      // small tier gives exactly what an engine that only ever loaded the small tier holds, and forth again
      const gpuLarge = (await getInfo(page)).gpuBytesEstimate;
      assert.deepEqual((await setTier(page, S)).tier, S);
      await waitTierShown(page, S);
      const gpuSmall = (await getInfo(page)).gpuBytesEstimate;
      const eSmall = await accError(page, S, "fx");
      assert.deepEqual((await setTier(page, L)).tier, L);
      await waitTierShown(page, L);
      const gpuLarge2 = (await getInfo(page)).gpuBytesEstimate;
      Object.assign(numbers, { gpuPeakBytes: gpuPeak, gpuLargeBytes: gpuLarge, gpuSmallBytes: gpuSmall, gpuSmallOnlyBytes: gpuSmallOnly, gpuLargeAgainBytes: gpuLarge2 });
      c.numbers(numbers);
      assert.ok(seen.smallWhileLoading >= 1, "never saw the complete small tier while the large one was loading");
      assert.ok(seen.large >= 1, "never saw the large tier");
      expectBelow(worstSmall, GATE.maxRel, "small tier while upgrading: max relative error");
      expectBelow(worstLarge, GATE.maxRel, "large tier after the swap: max relative error");
      expectAcc(eSmall, "small tier after stepping back");
      // (both tiers are complete on the GPU only inside the swap itself, which no sample can see)
      assert.ok(gpuPeak <= gpuSmallOnly + gpuLarge, "more GPU memory in use than both tiers need");
      assert.ok(gpuLarge > gpuSmall, "the tiers do not differ in size");
      assert.equal(gpuSmall, gpuSmallOnly, "the large tier was not freed completely");
      assert.equal(gpuLarge2, gpuLarge, "the small tier was not freed completely");
      assert.deepEqual(errorsOf(await getEvents(page)), []);
      assert.deepEqual(page.problems, []);
    } finally {
      browser.setIntercept(null);
      await browser.closePage(page);
    }
  });

  await t.test(`${backend}: automatic tier choice follows the canvas, bounded by the memory budget`, async (c) => {
    const page = await open({ viewport: { width: 900, height: 700 } });
    try {
      // expected: the smallest tier whose plate pixels are at least the device pixels they cover
      const expected = (cw, ch) => {
        for (const tier of tierNames) {
          const m = fixture.manifest(tier);
          if (Math.min(cw / m.safe_rect[2], ch / m.safe_rect[3]) <= 1.0001) return tier;
        }
        return L;
      };
      const sizeFor = (tier, k) => {
        const m = fixture.manifest(tier);
        return [Math.floor(m.safe_rect[2] * k), Math.floor(m.safe_rect[3] * k)];
      };
      const steps = [sizeFor(S, 0.9), sizeFor(M, 0.9), sizeFor(L, 0.95), sizeFor(L, 1.8)];
      assert.deepEqual(steps.map(([w, h]) => expected(w, h)), [S, M, L, L], "the test's own canvas sizes");
      await make(page, { backend, tier: "auto" }, steps[0]);
      const chosen = [];
      const reasons = [];
      for (const [w, h] of steps) {
        await page.evaluate(([cw, ch]) => window.harness.setCss(cw, ch), [w, h]);
        await page.waitForFunction(([cw, ch]) => window.harness.canvas.width === cw && window.harness.canvas.height === ch, [w, h]);
        const want = expected(w, h);
        await waitTierShown(page, want, 20000);
        const info = await getInfo(page);
        chosen.push(info.tier);
        reasons.push(info.tierReason);
        assert.equal(info.tierSetting, "auto");
        assert.match(info.tierReason, /^auto: canvas/);
      }
      // a smaller canvas does not make the engine reload a smaller plate
      await page.evaluate(([cw, ch]) => window.harness.setCss(cw, ch), steps[0]);
      await page.waitForFunction(([cw]) => window.harness.canvas.width === cw, steps[0]);
      await sleep(600);
      const after = await getInfo(page);
      assert.equal(after.tier, L, "stepped down after the canvas shrank");
      const gpuLarge = after.gpuBytesEstimate;
      // an explicit setting overrides the canvas; an unknown name is refused and leaves the picture alone
      const explicit = await setTier(page, S);
      assert.deepEqual([explicit.tier, explicit.ok], [S, true]);
      const unknown = await setTier(page, "no-such-tier");
      const stay = await getInfo(page);
      assert.deepEqual([unknown.ok, unknown.tier, stay.tier, stay.tierSetting], [false, S, S, S]);
      assert.match(unknown.reason, /not a tier of this plate/);
      // memory budget: a canvas that wants the large tier, a budget below what the large tier needs
      await browser.closePage(page);
      const page2 = await open({ viewport: { width: 900, height: 700 } });
      try {
        await make(page2, { backend, tier: "auto", memoryBudgetMB: (gpuLarge * 0.5) / 1048576 }, steps[3]);
        await page2.evaluate(() => window.harness.waitIdle());
        await sleep(500);
        await page2.evaluate(() => window.harness.waitIdle());
        const tight = await getInfo(page2);
        c.numbers({ canvases: steps.map((s) => s.join("x")).join(" "), chosen: chosen.join(" "), budgetMB: (gpuLarge * 0.5) / 1048576, withBudget: tight.tier });
        c.note(`reasons: ${reasons.join(" | ")} | budget: ${tight.tierReason}`);
        assert.notEqual(tight.tier, L, "the budget was ignored");
        assert.match(tight.tierReason, /GPU memory/);
        assert.equal(tight.tierHeld, L);
        assert.ok(tight.tierLeftOut.length >= 1 && tight.tierLeftOut.every((x) => x.by === "budget"), JSON.stringify(tight.tierLeftOut));
        assert.equal(tight.tierLeftOut[tight.tierLeftOut.length - 1].tier, L);
        assert.equal(tight.tierComplete, true);
        assert.deepEqual(errorsOf(await getEvents(page2)), []);
        assert.deepEqual(page2.problems, []);
      } finally {
        await browser.closePage(page2);
      }
      // a limit on the plate size (the rule for phones and tablets, here set by the option): the canvas asks
      // for the large tier, the automatic choice stops below it and says so; the setting still gets it
      const page4 = await open({ viewport: { width: 900, height: 700 } });
      try {
        const large = fixture.manifest(L);
        const below = tierNames.filter((tier) => fixture.manifest(tier).width * fixture.manifest(tier).height < large.width * large.height).pop();
        await make(page4, { backend, tier: "auto", autoTierMaxPixels: large.width * large.height - 1 }, steps[3]);
        await waitTierShown(page4, below, 20000);
        await page4.evaluate(() => window.harness.waitIdle());
        await sleep(500);
        await page4.evaluate(() => window.harness.waitIdle());
        const limited = await getInfo(page4);
        assert.deepEqual([limited.tier, limited.tierTarget, limited.tierHeld, limited.tierComplete], [below, below, L, true]);
        assert.deepEqual(limited.tierLeftOut, [{ tier: L, by: "limit" }]);
        assert.equal(limited.autoTierMaxPixels, large.width * large.height - 1);
        assert.match(limited.tierReason, new RegExp(`^auto: ${L} would fit the canvas, but the automatic choice takes no plate above [0-9.]+ megapixels on this page \\(option autoTierMaxPixels\\); using ${below}$`));
        const byHand = await setTier(page4, L);
        const shown = await getInfo(page4);
        assert.deepEqual([byHand.tier, byHand.ok, shown.tier, shown.tierHeld, shown.tierReason], [L, true, L, null, `setting ${L}`]);
        // back to the automatic choice: what is on screen stays, and nothing is held back any more
        await setTier(page4, "auto");
        const back = await getInfo(page4);
        assert.deepEqual([back.tier, back.tierSetting, back.tierHeld], [L, "auto", null]);
        assert.deepEqual(errorsOf(await getEvents(page4)), []);
        assert.deepEqual(page4.problems, []);
      } finally {
        await browser.closePage(page4);
      }
      // the page can say on what its limit holds: the tier reason then says that
      const page6 = await open({ viewport: { width: 900, height: 700 } });
      try {
        const large = fixture.manifest(L);
        const below = tierNames.filter((tier) => fixture.manifest(tier).width * fixture.manifest(tier).height < large.width * large.height).pop();
        await make(page6, { backend, tier: "auto", autoTierMaxPixels: large.width * large.height - 1, autoTierMaxWhy: "a device that was tried before" }, steps[3]);
        await waitTierShown(page6, below, 20000);
        const told = await getInfo(page6);
        assert.match(told.tierReason, new RegExp(`^auto: ${L} would fit the canvas, but the automatic choice takes no plate above [0-9.]+ megapixels on a device that was tried before; using ${below}$`));
        assert.equal(told.tierHeld, L);
      } finally {
        await browser.closePage(page6);
      }
      // a limit of exactly the large tier's size, or none (0), leaves the choice alone
      for (const autoTierMaxPixels of [fixture.manifest(L).width * fixture.manifest(L).height, 0]) {
        const page5 = await open({ viewport: { width: 900, height: 700 } });
        try {
          await make(page5, { backend, tier: "auto", autoTierMaxPixels }, steps[3]);
          await waitTierShown(page5, L, 20000);
          const info = await getInfo(page5);
          assert.deepEqual([info.tier, info.tierHeld, info.autoTierMaxPixels], [L, null, autoTierMaxPixels || null]);
        } finally {
          await browser.closePage(page5);
        }
      }
      // a tier name the plate does not have (a stored setting from another plate): automatic choice, reported
      const page3 = await open({ viewport: { width: 900, height: 700 } });
      try {
        await make(page3, { backend, tier: "8k" }, steps[1]);
        await waitTierShown(page3, M, 20000);
        const info = await getInfo(page3);
        const errors = errorsOf(await getEvents(page3));
        assert.equal(info.tierSetting, "auto");
        assert.match(info.tierReason, /"8k" is not a tier of this plate.*auto: canvas/);
        assert.deepEqual(errors.map((e) => [e.code, e.fatal]), [["option", false]]);
      } finally {
        await browser.closePage(page3);
      }
      assert.deepEqual(chosen, [S, M, L, L]);
    } catch (err) {
      try {
        await browser.closePage(page);
      } catch {
        /* already closed */
      }
      throw err;
    }
  });

  await t.test(`${backend}: the automatic choice says so when it changes without a load: a load given up, other tiers left out, a limit lifted`, async (c) => {
    // The files of the large tier take their time: long enough to change the canvas while they are on their way.
    let slow = true;
    browser.setIntercept((ctx) => (slow && ctx.path.startsWith(urlPath(L, "")) && ctx.path.endsWith(".png") ? { delayMs: 5000 } : null));
    const page = await open({ viewport: { width: 900, height: 700 } });
    try {
      const sizeFor = (tier, k) => {
        const m = fixture.manifest(tier);
        return [Math.floor(m.safe_rect[2] * k), Math.floor(m.safe_rect[3] * k)];
      };
      const area = (tier) => fixture.manifest(tier).width * fixture.manifest(tier).height;
      const small = sizeFor(M, 0.9); // asks for the middle tier
      const large = sizeFor(L, 1.8); // asks for the large one
      const resize = async ([w, h]) => {
        await page.evaluate(([cw, ch]) => window.harness.setCss(cw, ch), [w, h]);
        await page.waitForFunction(([cw, ch]) => window.harness.canvas.width === cw && window.harness.canvas.height === ch, [w, h]);
      };
      const state = (fn, arg) => page.waitForFunction(fn, arg, { timeout: 10000, polling: 25 });
      const notes = async () => (await getEvents(page)).filter((x) => x.type === "status" && x.status === "tier").map((x) => `${x.tier}:${x.state}`);
      await make(page, { backend, tier: "auto" }, small);
      await waitTierShown(page, M, 20000);
      await page.evaluate(() => window.harness.waitIdle());
      assert.deepEqual((await notes()).filter((x) => x.endsWith(":choice")), [], "nothing to say while the first tiers arrive");
      await getEvents(page, true);

      // the canvas grows: the large tier is on its way, and says so itself
      await resize(large);
      await state((name) => window.harness.info().tierTarget === name && window.harness.info().loading !== null, L);
      assert.deepEqual(await notes(), [`${L}:loading`]);
      // ... and shrinks again before the tier has arrived: the load is given up with none in its place.
      // Nothing else would tell the application: no tier arrives, none fails.
      await resize(small);
      await state((name) => window.harness.info().tierTarget === name, M);
      let info = await getInfo(page);
      assert.deepEqual([info.tier, info.tierTarget, info.loading, info.tierHeld, info.tierLeftOut], [M, M, null, null, []]);
      assert.deepEqual(await notes(), [`${L}:loading`, `${M}:choice`]);
      slow = false;
      await sleep(800);
      assert.deepEqual((await getEvents(page)).filter((x) => x.type === "tier").map((x) => x.tier), [], "a tier arrived although its load was given up");
      assert.deepEqual(await notes(), [`${L}:loading`, `${M}:choice`], "said once");

      // a limit on the automatic choice, set by the page after the start: the canvas asks for the large tier
      // again, the target stays, and what is left out is said (the line under the Quality keys lives on this)
      await page.evaluate(([n, why]) => window.harness.engine.setAutoTierMax(n, why), [area(L) - 1, "a device that was tried before"]);
      assert.deepEqual([(await getInfo(page)).autoTierMaxPixels, (await getInfo(page)).tierHeld], [area(L) - 1, null]);
      await getEvents(page, true);
      await resize(large);
      await state((name) => window.harness.info().tierHeld === name, L);
      info = await getInfo(page);
      assert.deepEqual([info.tier, info.tierTarget, info.loading, info.tierHeld, info.tierLeftOut], [M, M, null, L, [{ tier: L, by: "limit" }]]);
      assert.match(info.tierReason, new RegExp(`^auto: ${L} would fit the canvas, but the automatic choice takes no plate above [0-9.]+ megapixels on a device that was tried before; using ${M}$`));
      assert.deepEqual(await notes(), [`${M}:choice`]);
      // smaller again: nothing is left out any more, which is said as well
      await resize(small);
      await state(() => window.harness.info().tierHeld === null);
      assert.deepEqual([(await getInfo(page)).tierLeftOut, await notes()], [[], [`${M}:choice`, `${M}:choice`]]);
      // a canvas that changes and leaves the answer as it is says nothing
      await resize(sizeFor(M, 0.8));
      await sleep(700);
      assert.deepEqual(await notes(), [`${M}:choice`, `${M}:choice`]);

      // the limit is lifted while the canvas asks for the large tier: it is loaded, nobody pressed a key
      await resize(large);
      await state((name) => window.harness.info().tierHeld === name, L);
      await getEvents(page, true);
      await page.evaluate(() => window.harness.engine.setAutoTierMax(undefined));
      await waitTierShown(page, L, 20000);
      info = await getInfo(page);
      assert.deepEqual([info.tier, info.tierHeld, info.tierLeftOut, info.autoTierMaxPixels], [L, null, [], null]);
      assert.match(info.tierReason, /^auto: canvas/);
      assert.deepEqual(await notes(), [`${L}:loading`], "a load that starts reports itself, and that is all");
      expectAcc(await accError(page, L, "fx"), "the large tier after the limit was lifted");
      // a limit that comes while a larger tier is on screen leaves the picture (the choice never steps down),
      // and with a tier chosen by name nothing counts as left out
      await getEvents(page, true);
      await page.evaluate((n) => window.harness.engine.setAutoTierMax(n), area(L) - 1);
      info = await getInfo(page);
      assert.deepEqual([info.tier, info.tierTarget, info.tierHeld, info.tierLeftOut, info.autoTierMaxPixels], [L, L, null, [], area(L) - 1]);
      const named = await setTier(page, M);
      info = await getInfo(page);
      assert.deepEqual([named.ok, info.tier, info.tierSetting, info.tierHeld, info.tierLeftOut], [true, M, M, null, []]);
      // back to the automatic choice with the middle tier on screen: now the large one is left out
      await setTier(page, "auto");
      await state((name) => window.harness.info().tierHeld === name, L);
      info = await getInfo(page);
      assert.deepEqual([info.tier, info.tierTarget, info.tierLeftOut], [M, M, [{ tier: L, by: "limit" }]]);
      assert.match(info.tierReason, /on this page \(option autoTierMaxPixels\); using/);
      // 0 from the page: no limit of any kind
      await page.evaluate(() => window.harness.engine.setAutoTierMax(0));
      await waitTierShown(page, L, 20000);
      assert.equal((await getInfo(page)).autoTierMaxPixels, null);
      assert.deepEqual(errorsOf(await getEvents(page)), []);
      assert.deepEqual(page.problems, []);
      c.numbers({ small: small.join("x"), large: large.join("x") });
    } finally {
      browser.setIntercept(null);
      await browser.closePage(page);
    }
  });

  await t.test(`${backend}: load order is room, sign, level, lit emitters, then the rest`, async (c) => {
    const mark = browser.server.log.length;
    const page = await open();
    try {
      await make(page, { backend, tier: L, workers: 1 }); // one worker: requests are strictly sequential
      await waitTierShown(page, L);
      const log = browser.server.log.slice(mark);
      const numbers = {};
      for (const tier of [S, L]) {
        const man = fixture.manifest(tier);
        const tiles = flatTiles(man);
        const got = pngRequests(log, tier);
        const want = tiles
          .map((x, i) => ({ file: x.file, cls: loadClassOf(x.emitter, FX), i }))
          .sort((a, b) => a.cls - b.cls || a.i - b.i);
        assert.deepEqual(got, want.map((x) => x.file), `${tier}: order of the tile requests`);
        numbers[`${tier}_requests`] = got.length;
        numbers[`${tier}_classes`] = [0, 1, 2, 3, 4].map((k) => want.filter((x) => x.cls === k).length).join("/");
      }
      // the whole small tier is requested before anything of the large one
      const firstLarge = log.findIndex((r) => r.path.startsWith(urlPath(L, "")) && r.path.endsWith(".png"));
      const lastSmall = log.map((r) => r.path.startsWith(urlPath(S, "")) && r.path.endsWith(".png")).lastIndexOf(true);
      assert.ok(firstLarge > lastSmall, "large tier requested before the small one was complete");
      c.numbers(numbers);
      assert.deepEqual(page.problems, []);
    } finally {
      await browser.closePage(page);
    }
  });

  await t.test(`${backend}: an emitter counts as zero until all its tiles are present`, async (c) => {
    const man = fixture.manifest(S);
    const a = man.emitters.find((e) => e.id === "led.0.a");
    assert.ok(a.tiles.length >= 2, "the test needs an emitter with two tiles");
    const late = urlPath(S, a.tiles[a.tiles.length - 1].file);
    let release = null;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    browser.setIntercept(async (ctx) => {
      if (ctx.path === late) await gate; // hold the last tile of the emitter back
      return null;
    });
    const page = await open();
    try {
      await make(page, { backend, tier: S });
      const total = flatTiles(man).length;
      await page.waitForFunction((n) => {
        const l = window.harness.engine.info.loading;
        return !!l && l.tilesDone === n - 1;
      }, total);
      const before = await sample(page);
      assert.ok(before.acc, "nothing on screen");
      const eBefore = relativeError(before.acc.data, refs[S].f32("acc_noA.f32"), GATE.floor);
      const vsFull = relativeError(before.acc.data, refs[S].f32("acc_fx.f32"), GATE.floor);
      const l = before.info.loading;
      assert.deepEqual([l.waitingLit, l.done, l.emittersReady, before.info.tierComplete], [1, false, l.emittersTotal - 1, false]);
      assert.ok(l.fraction < 1);
      release();
      await waitTierShown(page, S);
      const eAfter = await accError(page, S, "fx");
      c.numbers({ withoutEmitterMaxRel: eBefore.maxRel, sameBufferVsFullReferenceMaxRel: vsFull.maxRel, afterMaxRel: eAfter.maxRel, fractionWhileWaiting: l.fraction });
      expectAcc(eBefore, "while a tile is missing (reference without the emitter)");
      assert.ok(vsFull.maxRel > 0.05, "the reference with and without the emitter do not differ enough to tell");
      expectAcc(eAfter, "after the tile arrived");
      assert.deepEqual(page.problems, []);
    } finally {
      release();
      browser.setIntercept(null);
      await browser.closePage(page);
    }
  });

  // ---------------------------------------------------------------------------------------------------------
  // failures

  /** Start an engine on the small tier with one tile sabotaged; returns what the engine reported. */
  async function withSabotage(c, { victim, intercept, engine = {}, after }) {
    const mark = browser.server.log.length;
    browser.setIntercept(intercept);
    const page = await open();
    try {
      await make(page, { backend, tier: S, ...engine });
      await page.evaluate(() => window.harness.waitIdle());
      await page.waitForFunction(() => window.harness.engine.info.tierComplete);
      const info = await getInfo(page);
      const events = await getEvents(page);
      const requests = browser.server.log.slice(mark).filter((r) => r.path === urlPath(S, victim)).length;
      return await after({ page, info, events, requests });
    } finally {
      browser.setIntercept(null);
      await browser.closePage(page);
    }
  }

  await t.test(`${backend}: a tile with a wrong checksum is left out and reported`, async (c) => {
    const man = fixture.manifest(S);
    const a = man.emitters.find((e) => e.id === "led.0.a");
    const b = man.emitters.find((e) => e.id === "led.0.b");
    assert.deepEqual(a.tiles[0].size, b.tiles[0].size, "the test needs two tiles of the same size");
    const victim = a.tiles[0].file;
    // a valid PNG of the right size with other content: only the checksum can tell
    const impostor = path.join(fixture.tierDir(S), b.tiles[0].file);
    await withSabotage(c, {
      victim,
      intercept: (ctx) => (ctx.path === urlPath(S, victim) ? { file: impostor } : null),
      after: async ({ page, info, events, requests }) => {
        const errors = errorsOf(events);
        const e = await accError(page, S, "noA");
        const got = (await readAccumulation(page)).data;
        const vsFull = relativeError(got, refs[S].f32("acc_fx.f32"), GATE.floor);
        // the emitter is left out as a whole: showing its other tile alone would be this picture
        const vsPartial = relativeError(got, refs[S].f32("acc_skipNearA.f32"), GATE.floor);
        c.numbers({ errors: errors.length, code: errors[0] && errors[0].code, requests, maxRelWithoutEmitter: e.maxRel, maxRelVsUndamaged: vsFull.maxRel, maxRelVsPartialEmitter: vsPartial.maxRel });
        assert.ok(vsPartial.maxRel > 0.01, "the emitter's remaining tile is too faint to tell whether it is shown");
        // the loading indicator stays: the tier on screen lacks an emitter
        assert.ok(info.loading, "info.loading is null although an emitter is missing");
        assert.deepEqual([info.loading.tier, info.loading.failed, info.loading.emittersTotal - info.loading.emittersReady], [S, 1, 1]);
        assert.equal(errors.length, 1, JSON.stringify(errors));
        assert.deepEqual([errors[0].code, errors[0].file, errors[0].id, errors[0].tier, errors[0].fatal], ["checksum", victim, "led.0.a", S, false]);
        assert.match(errors[0].message, /checksum/);
        assert.equal(info.checksumFailures.length, 1);
        assert.equal(info.checksumFailures[0].file, victim);
        assert.notEqual(info.checksumFailures[0].expected, info.checksumFailures[0].got);
        assert.equal(info.tileFailures.length, 1);
        assert.equal(requests, 2, "a damaged download is fetched once more, bypassing the HTTP cache");
        assert.equal(events.filter((x) => x.type === "tier").pop().failed, 1);
        expectAcc(e, "picture without the emitter of the damaged tile");
        assert.ok(vsFull.maxRel > 0.05, "the damaged tile makes no visible difference: the test proves nothing");
        assert.deepEqual(page.problems, []);
      },
    });
  });

  await t.test(`${backend}: a missing tile (404) is left out and reported`, async (c) => {
    const man = fixture.manifest(S);
    const victim = man.emitters.find((e) => e.id === "level.2").tiles[1].file;
    await withSabotage(c, {
      victim,
      intercept: (ctx) => (ctx.path === urlPath(S, victim) ? { status: 404, body: "not found\n" } : null),
      after: async ({ page, info, events, requests }) => {
        const errors = errorsOf(events);
        const e = await accError(page, S, "noLevel2");
        c.numbers({ errors: errors.length, code: errors[0] && errors[0].code, requests, maxRelWithoutEmitter: e.maxRel });
        assert.equal(errors.length, 1, JSON.stringify(errors));
        assert.deepEqual([errors[0].code, errors[0].file, errors[0].id], ["http", victim, "level.2"]);
        assert.match(errors[0].message, /404/);
        // the tier is on screen: the report says what that means for the picture
        assert.deepEqual([errors[0].shown, /The picture is shown without it\.$/.test(errors[0].message)], [true, true], errors[0].message);
        assert.equal(info.checksumFailures.length, 0);
        assert.equal(info.tileFailures.length, 1);
        assert.equal(requests, 1, "a 404 is not retried at once");
        expectAcc(e, "picture without the emitter of the missing tile");
        assert.deepEqual(page.problems.filter((p) => !/404/.test(p)), []);
      },
    });
  });

  await t.test(`${backend}: a truncated PNG is left out and reported`, async (c) => {
    const man = fixture.manifest(S);
    const victim = man.emitters.find((e) => e.id === "led.0.a").tiles[0].file;
    await withSabotage(c, {
      victim,
      intercept: (ctx) => (ctx.path === urlPath(S, victim) ? { transform: (buf) => buf.subarray(0, Math.floor(buf.length * 0.6)) } : null),
      after: async ({ page, info, events, requests }) => {
        const errors = errorsOf(events);
        const e = await accError(page, S, "noA");
        c.numbers({ errors: errors.length, code: errors[0] && errors[0].code, requests, maxRelWithoutEmitter: e.maxRel });
        assert.equal(errors.length, 1, JSON.stringify(errors));
        assert.deepEqual([errors[0].code, errors[0].file], ["png", victim]);
        assert.equal(info.tileFailures.length, 1);
        assert.equal(requests, 2);
        expectAcc(e, "picture without the emitter of the broken tile");
        assert.deepEqual(page.problems, []);
      },
    });
  });

  await t.test(`${backend}: failing downloads are retried without bothering anyone`, async (c) => {
    const man = fixture.manifest(S);
    const victim = man.emitters.find((e) => e.id === "room.key").tiles[0].file;
    const numbers = {};
    // "dies half way": headers and part of the body arrive, then the connection drops.
    // (A connection dropped before any response would be retried by the browser itself.)
    for (const [name, fault] of [["cutOff", { truncate: 700 }], ["status503", { status: 503, body: "busy\n" }]]) {
      let n = 0;
      await withSabotage(c, {
        victim,
        intercept: (ctx) => (ctx.path === urlPath(S, victim) && ++n <= 2 ? fault : null),
        after: async ({ page, info, events, requests }) => {
          const e = await accError(page, S, "fx");
          numbers[`${name}_requests`] = requests;
          numbers[`${name}_maxRel`] = e.maxRel;
          numbers[`${name}_loadMs`] = info.loadMs;
          assert.equal(requests, 3, `${name}: two failures, then success`);
          assert.deepEqual(errorsOf(events), [], name);
          assert.equal(info.tileFailures.length, 0, name);
          expectAcc(e, `${name}: picture after the retries`);
        },
      });
    }
    c.numbers(numbers);
  });

  await t.test(`${backend}: a tile lost to a network outage comes back when the network does`, async (c) => {
    const man = fixture.manifest(S);
    const victim = man.emitters.find((e) => e.id === "led.0.a").tiles[0].file;
    let down = true;
    await withSabotage(c, {
      victim,
      engine: { decode: { retries: 1 } },
      intercept: (ctx) => (down && ctx.path === urlPath(S, victim) ? { truncate: 300 } : null),
      after: async ({ page, info, events, requests }) => {
        const errors = errorsOf(events);
        assert.equal(errors.length, 1, JSON.stringify(errors));
        assert.deepEqual([errors[0].code, errors[0].file], ["network", victim]);
        assert.equal(requests, 2, "one retry was allowed");
        assert.equal(info.tileFailures.length, 1);
        const eOut = await accError(page, S, "noA");
        expectAcc(eOut, "picture during the outage");
        assert.ok(info.loading && info.loading.failed === 1, "the loading indicator has to stay during the outage");
        // the browser reports that the network is back: failed tiles are tried again at once
        down = false;
        await page.evaluate(() => window.dispatchEvent(new Event("online")));
        await page.waitForFunction(() => window.harness.engine.info.tierComplete && !window.harness.engine.info.loading);
        const eBack = await accError(page, S, "fx");
        const after = await getInfo(page);
        c.numbers({ requestsDuringOutage: requests, maxRelDuringOutage: eOut.maxRel, maxRelAfterRetry: eBack.maxRel });
        expectAcc(eBack, "picture after the retry");
        assert.equal(errorsOf(await getEvents(page)).length, 1, "the retry reported nothing new");
        assert.equal(after.tileFailures.length, 0, "the tile is no longer listed as failed");
      },
    });
  });

  await t.test(`${backend}: a failed tile is tried again by itself after a few seconds`, async (c) => {
    const man = fixture.manifest(S);
    const victim = man.emitters.find((e) => e.id === "sign").tiles[0].file;
    let n = 0;
    const times = [];
    await withSabotage(c, {
      victim,
      engine: { decode: { retries: 0 } },
      // unavailable for the first two requests: the first load and the first automatic retry fail
      intercept: (ctx) => {
        if (ctx.path !== urlPath(S, victim)) return null;
        times.push(Date.now());
        return ++n <= 1 ? { status: 503, body: "busy\n" } : null;
      },
      after: async ({ page, info, events }) => {
        assert.deepEqual(errorsOf(events).map((e) => e.code), ["http"]);
        assert.equal(info.tileFailures.length, 1);
        assert.equal(info.tileFailures[0].status, 503);
        await page.waitForFunction(() => window.harness.engine.info.tileFailures.length === 0 && window.harness.engine.info.tierComplete, null, { timeout: 20000 });
        const e = await accError(page, S, "fx");
        c.numbers({ requests: times.length, retryAfterMs: times[1] - times[0], maxRel: e.maxRel });
        assert.equal(times.length, 2);
        assert.ok(times[1] - times[0] >= 2500 && times[1] - times[0] < 8000, `retried after ${times[1] - times[0]} ms`);
        expectAcc(e, "picture after the automatic retry");
        assert.equal(errorsOf(await getEvents(page)).length, 1);
      },
    });
  });

  await t.test(`${backend}: an upgrade that cannot be completed never replaces the picture`, async (c) => {
    const man = fixture.manifest(L);
    const victim = urlPath(L, man.emitters.find((e) => e.id === "sign").tiles[0].file);
    browser.setIntercept((ctx) => (ctx.path === victim ? { status: 404, body: "not found\n" } : null));
    const page = await open();
    try {
      const started = Date.now();
      await make(page, { backend, tier: L });
      const r = await setTier(page, L);
      const info = await getInfo(page);
      const events = await getEvents(page);
      const e = await accError(page, S, "fx");
      const errors = errorsOf(events);
      c.numbers({ shown: info.tier, ok: r.ok ? 1 : 0, errors: errors.map((x) => x.code).join(","), maxRel: e.maxRel });
      c.note(`reason: ${r.reason}`);
      assert.deepEqual([r.tier, r.ok], [S, false]);
      assert.match(r.reason, new RegExp(`${L} could not be used`));
      assert.equal(info.tier, S);
      assert.equal(info.tierComplete, true);
      assert.deepEqual(errors.map((x) => x.code), ["http", "tier"]);
      assert.equal(errors[1].fatal, false);
      // the file belongs to a tier that never reached the screen: its report claims nothing about the picture
      assert.deepEqual([errors[0].shown, /picture is shown without it/.test(errors[0].message)], [false, false], errors[0].message);
      assert.deepEqual([errors[1].tier, errors[1].showing, errors[1].transient], [L, S, false]);
      assert.ok(Date.now() - started < 15000, "a missing file must not be waited for");
      assert.deepEqual(events.filter((x) => x.type === "tier").map((x) => x.tier), [S]);
      expectAcc(e, "the small tier stays on screen, whole");
      // asking again tries again; with the file back it works
      browser.setIntercept(null);
      const again = await setTier(page, L);
      assert.deepEqual([again.tier, again.ok], [L, true]);
      expectAcc(await accError(page, L, "fx"), "the large tier after the second attempt");
    } finally {
      browser.setIntercept(null);
      await browser.closePage(page);
    }
  });

  // A canvas for which the automatic choice wants the largest tier.
  const wantsLarge = () => {
    const m = fixture.manifest(L);
    return [Math.floor(m.safe_rect[2] * 1.8), Math.floor(m.safe_rect[3] * 1.8)];
  };
  const tierEvents = (events) => events.filter((x) => x.type === "tier").map((x) => x.tier);
  const tierNotes = (events, tier) => events.filter((x) => x.type === "status" && x.status === "tier" && x.tier === tier).map((x) => x.state);

  await t.test(`${backend}: automatic choice: a tier that cannot be loaded for a while gives way to the next best at once and is tried again until it is there`, async (c) => {
    // The server answers 503 for everything of the large tier during the first seconds of the page.
    let away = true;
    const hits = [];
    browser.setIntercept((ctx) => {
      if (!ctx.path.startsWith(urlPath(L, ""))) return null;
      if (ctx.path === urlPath(L, "manifest.json")) hits.push(Date.now());
      return away ? { status: 503, body: "busy\n" } : null;
    });
    const page = await open({ viewport: { width: 900, height: 700 } });
    try {
      const delays = [1200, 2500];
      const t0 = Date.now();
      await make(page, { backend, tier: "auto", load: { retries: 1, tierRetryMs: delays } }, wantsLarge());
      // the next best tier, without waiting for anything
      await waitTierShown(page, M, 20000);
      const nextBestMs = Date.now() - t0;
      let info = await getInfo(page);
      let events = await getEvents(page);
      let errors = errorsOf(events);
      assert.deepEqual(errors.map((x) => [x.code, x.tier, x.fatal, x.transient, x.reason, x.showing, x.retryInMs]), [["tier", L, false, true, "HTTP 503", M, delays[0]]]);
      assert.match(errors[0].message, new RegExp(`^The ${L} plate could not be used: Could not load the ${L} plate manifest \\(http.*manifest\\.json\\): HTTP 503\\. Using ${M}\\. It will be tried again in \\d+ s\\.$`));
      assert.equal(info.tierSetting, "auto");
      assert.match(info.tierReason, new RegExp(`^auto: canvas .*; ${L} could not be used \\(.*HTTP 503\\), it will be tried again$`));
      assert.deepEqual(info.unusableTiers, [{ tier: L, reason: "HTTP 503", transient: true, retrying: true }]);
      expectAcc(await accError(page, M, "fx"), "the next best tier while the large one is away");
      // the following attempts fail the same way: nobody is told again, the picture stays
      await page.waitForFunction((n) => window.harness.events().filter((x) => x.type === "status" && x.status === "tier" && x.state === "failed").length >= n, 3, { timeout: 30000, polling: 50 });
      info = await getInfo(page);
      events = await getEvents(page);
      assert.equal(errorsOf(events).length, 1, "a repeated failure was reported again");
      assert.deepEqual([info.tier, info.tierComplete, info.loading], [M, true, null]);
      assert.deepEqual(tierNotes(events, L).slice(0, 6), ["loading", "failed", "loading", "failed", "loading", "failed"]);
      // two requests per attempt (retries: 1); the attempts keep their distance, the later the longer
      const attempts = hits.filter((_, i) => i % 2 === 0);
      assert.ok(attempts.length >= 3, `${attempts.length} attempts`);
      const gaps = [attempts[1] - attempts[0], attempts[2] - attempts[1]];
      // (an attempt that comes due while the next best tier is still loading waits for it: hence the margin)
      assert.ok(gaps[0] >= delays[0] && gaps[0] < delays[0] + 12000, `second attempt ${gaps[0]} ms after the first (${delays[0]} ms were asked for)`);
      assert.ok(gaps[1] >= delays[1] && gaps[1] < delays[1] + 12000, `third attempt ${gaps[1]} ms after the second (${delays[1]} ms were asked for)`);
      // the server recovers: the large tier arrives by itself, within the last delay and a load
      away = false;
      const back = Date.now();
      await waitTierShown(page, L, delays[1] + 20000);
      const healedMs = Date.now() - back;
      info = await getInfo(page);
      events = await getEvents(page);
      assert.equal(errorsOf(events).length, 1);
      assert.deepEqual(info.unusableTiers, []);
      assert.match(info.tierReason, /^auto: canvas [^;]*$/, "the reason still speaks of a failure");
      assert.deepEqual(tierEvents(events), [S, M, L]);
      expectAcc(await accError(page, L, "fx"), "the large tier after the server came back");
      // and nothing is tried again after that
      const n = hits.length;
      await sleep(delays[1] + 600);
      assert.equal(hits.length, n, "the tier was asked for again although it is on screen");
      assert.deepEqual(page.problems.filter((x) => !/503/.test(x)), []);
      c.numbers({ nextBestMs, secondAttemptAfterMs: gaps[0], thirdAttemptAfterMs: gaps[1], healedMs, attempts: attempts.length + 1 });
    } finally {
      browser.setIntercept(null);
      await browser.closePage(page);
    }
  });

  await t.test(`${backend}: automatic choice: when the network comes back the missing tier is asked for at once; a damaged one only when somebody asks`, async (c) => {
    const man = fixture.manifest(L);
    const page = await open({ viewport: { width: 900, height: 700 } });
    try {
      // (1) a dead connection, long delays: only the browser's "online" can bring the attempt forward
      let away = true;
      browser.setIntercept((ctx) => (away && ctx.path.startsWith(urlPath(L, "")) ? { truncate: 20 } : null));
      await make(page, { backend, tier: "auto", load: { retries: 0, tierRetryMs: [600000] } }, wantsLarge());
      await waitTierShown(page, M, 20000);
      let errors = errorsOf(await getEvents(page));
      assert.deepEqual(errors.map((x) => [x.code, x.tier, x.transient, x.showing]), [["tier", L, true, M]]);
      assert.match(errors[0].reason, /^(network error|incomplete transfer)$/);
      away = false;
      await sleep(1500);
      assert.equal((await getInfo(page)).tier, M, "tried again long before the delay was over");
      const t0 = Date.now();
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await waitTierShown(page, L, 20000);
      const onlineMs = Date.now() - t0;
      assert.deepEqual((await getInfo(page)).unusableTiers, []);
      await browser.closePage(page);

      // (2) a file of the tier is missing for good: the next best tier, and no attempt by the engine itself
      const victim = urlPath(L, man.emitters.find((e) => e.id === "sign").tiles[0].file);
      let gone = true;
      let asked = 0;
      browser.setIntercept((ctx) => {
        if (ctx.path !== victim) return null;
        asked++;
        return gone ? { status: 404, body: "not found\n" } : null;
      });
      const page2 = await open({ viewport: { width: 900, height: 700 } });
      try {
        await make(page2, { backend, tier: "auto", load: { tierRetryMs: [300] } }, wantsLarge());
        await waitTierShown(page2, M, 20000);
        let info = await getInfo(page2);
        errors = errorsOf(await getEvents(page2)).filter((x) => x.code === "tier");
        assert.deepEqual(errors.map((x) => [x.tier, x.transient, x.retryInMs, x.showing]), [[L, false, null, M]]);
        assert.match(errors[0].reason, /^1 of its \d+ tiles could not be loaded$/);
        assert.deepEqual(info.unusableTiers.map((x) => [x.tier, x.transient, x.retrying]), [[L, false, false]]);
        assert.ok(!/tried again/.test(info.tierReason), info.tierReason);
        const before = asked;
        await sleep(1500);
        assert.equal(asked, before, "a file that is not there was asked for again by the engine itself");
        assert.equal((await getInfo(page2)).tier, M);
        // somebody chooses Auto again while the file is still missing: one more attempt, said again
        let r = await setTier(page2, "auto");
        assert.deepEqual([r.tier, r.ok], [M, true]);
        assert.ok(asked > before, "setTier(\"auto\") did not try the tier again");
        assert.equal(errorsOf(await getEvents(page2)).filter((x) => x.code === "tier").length, 2, "the failure after a request was not reported");
        // the file is back: the next request brings the tier
        gone = false;
        r = await setTier(page2, "auto");
        info = await getInfo(page2);
        assert.deepEqual([r.tier, r.ok, info.tier, info.unusableTiers.length], [L, true, L, 0]);
        expectAcc(await accError(page2, L, "fx"), "the large tier after the file came back");
        c.numbers({ onlineMs, requestsForTheMissingFile: asked });
      } finally {
        await browser.closePage(page2);
      }
    } catch (err) {
      try {
        await browser.closePage(page);
      } catch {
        /* already closed */
      }
      throw err;
    } finally {
      browser.setIntercept(null);
    }
  });

  await t.test(`${backend}: a tier chosen by name that cannot be loaded leaves the picture, says why in a few words and is tried again later`, async (c) => {
    let away = true;
    browser.setIntercept((ctx) => (away && ctx.path === urlPath(M, "manifest.json") ? { hang: true } : null));
    const page = await open();
    try {
      await make(page, { backend, tier: S, load: { stallMs: 300, retries: 1, tierRetryMs: [1500] } });
      await waitTierShown(page, S, 20000);
      const t0 = Date.now();
      // while the engine tries, it says that something is being loaded, although nothing can be counted yet
      const pending = page.evaluate((name) => window.harness.engine.setTier(name), M);
      const during = await getInfo(page);
      assert.ok(during.loading && during.loading.tier === M && during.loading.pending === true && during.loading.fraction === undefined, JSON.stringify(during.loading));
      const r = await pending;
      const gaveUpMs = Date.now() - t0;
      let info = await getInfo(page);
      const errors = errorsOf(await getEvents(page));
      assert.deepEqual([r.tier, r.ok], [S, false]);
      // the reason names what was asked for, and why something else is shown (the address is for the diagnostics)
      assert.match(r.reason, new RegExp(`^setting ${M}; ${M} could not be used \\(Could not load the ${M} plate manifest \\(http[^ ]*manifest\\.json\\): connection stalled\\), it will be tried again$`));
      assert.equal((await getInfo(page)).tierReason, r.reason);
      assert.deepEqual(errors.map((x) => [x.code, x.tier, x.reason, x.transient, x.showing, x.fatal]), [["tier", M, "connection stalled", true, S, false]]);
      assert.match(errors[0].message, new RegExp(`Staying on ${S}\\. It will be tried again in \\d+ s\\.$`));
      assert.deepEqual([info.tier, info.tierSetting, info.tierComplete, info.loading], [S, M, true, null]);
      assert.ok(gaveUpMs >= 600 && gaveUpMs < 8000, `two stalled attempts of 300 ms were given up after ${gaveUpMs} ms`);
      // the server answers again: the tier that was asked for arrives without another request
      away = false;
      await waitTierShown(page, M, 20000);
      info = await getInfo(page);
      assert.deepEqual([info.tierSetting, info.unusableTiers.length], [M, 0]);
      assert.equal(errorsOf(await getEvents(page)).length, 1);
      expectAcc(await accError(page, M, "fx"), "the tier after the retry");
      c.numbers({ gaveUpMs, arrivedAfterMs: Date.now() - t0 });
    } finally {
      browser.setIntercept(null);
      await browser.closePage(page);
    }
  });

  await t.test(`${backend}: a tier chosen by name with a damaged file leaves the picture and is asked for once per request, the smallest tier included`, async (c) => {
    const page = await open();
    try {
      await make(page, { backend, tier: M });
      await waitTierShown(page, M, 20000);
      const numbers = {};
      // the smallest tier (the one that is shown first at every start) and a larger one, each with one file gone
      for (const victimTier of [S, L]) {
        const man = fixture.manifest(victimTier);
        const victim = urlPath(victimTier, man.emitters.find((e) => e.id === "sign").tiles[0].file);
        let gone = true;
        let asked = 0;
        browser.setIntercept((ctx) => {
          if (ctx.path !== victim) return null;
          asked++;
          return gone ? { status: 404, body: "not found\n" } : null;
        });
        const before = errorsOf(await getEvents(page)).length;
        let r = await setTier(page, victimTier);
        let info = await getInfo(page);
        assert.deepEqual([r.ok, r.tier, info.tier, info.tierSetting, info.tierComplete, info.loading], [false, M, M, victimTier, true, null], victimTier);
        assert.match(r.reason, new RegExp(`^setting ${victimTier}; .*${victimTier} could not be used \\(1 of its tiles failed to load\\)`));
        assert.equal(asked, 1, `${victimTier}: requests for the missing file`);
        let errors = errorsOf(await getEvents(page)).slice(before).filter((x) => x.code === "tier");
        assert.deepEqual(errors.map((x) => [x.tier, x.transient, x.retryInMs, x.showing, x.fatal]), [[victimTier, false, null, M, false]]);
        assert.match(errors[0].message, new RegExp(`Staying on ${M}\\.$`));
        // and that is that: nothing is asked for again by the engine itself, the picture is what it was
        const events = (await getEvents(page)).length;
        await sleep(1200);
        info = await getInfo(page);
        assert.equal(asked, 1, `${victimTier}: the engine asked for the missing file again by itself`);
        assert.deepEqual([info.tier, info.tierComplete, info.loading], [M, true, null]);
        assert.equal((await getEvents(page)).filter((x) => x.type === "status" && x.status === "tier").length, (await getEvents(page)).slice(0, events).filter((x) => x.type === "status" && x.status === "tier").length, "tiers were started in the background");
        expectAcc(await accError(page, M, "fx"), `${victimTier} failed: the picture`);
        // asked for again while the file is still gone: one more attempt, the same answer
        r = await setTier(page, victimTier);
        assert.deepEqual([r.ok, r.tier, asked], [false, M, 2], victimTier);
        errors = errorsOf(await getEvents(page)).slice(before).filter((x) => x.code === "tier");
        assert.equal(errors.length, 2, "a failure after a request has to be reported, also when it is the same as before");
        // the file is back: the next request brings the tier; then back to the one in the middle
        gone = false;
        r = await setTier(page, victimTier);
        info = await getInfo(page);
        assert.deepEqual([r.ok, r.tier, info.tier, info.unusableTiers.length], [true, victimTier, victimTier, 0], victimTier);
        expectAcc(await accError(page, victimTier, "fx"), `${victimTier} after its file came back`);
        r = await setTier(page, M);
        assert.deepEqual([r.ok, r.tier], [true, M]);
        numbers[`${victimTier}_requests`] = asked;
      }
      c.numbers(numbers);
    } finally {
      browser.setIntercept(null);
      await browser.closePage(page);
    }
  });

  await t.test(`${backend}: what the tier on screen lacks is asked for again for as long as the page lives`, async (c) => {
    const man = fixture.manifest(S);
    const victim = man.emitters.find((e) => e.id === "sign").tiles[0].file;
    const times = [];
    const failFirst = 5;
    await withSabotage(c, {
      victim,
      // no retry inside a download, two quick rounds, then the slow ones
      engine: { decode: { retries: 0 }, load: { tileRetryMs: [150, 150], tierRetryMs: [600, 1200] } },
      intercept: (ctx) => {
        if (ctx.path !== urlPath(S, victim)) return null;
        times.push(Date.now());
        return times.length <= failFirst ? { status: 503, body: "busy\n" } : null;
      },
      after: async ({ page, info }) => {
        assert.equal(info.tileFailures.length, 1);
        await page.waitForFunction(() => window.harness.engine.info.tileFailures.length === 0 && window.harness.engine.info.tierComplete && !window.harness.engine.info.loading, null, { timeout: 30000, polling: 50 });
        const gaps = times.slice(1).map((v, i) => v - times[i]);
        assert.equal(times.length, failFirst + 1, "requests for the tile");
        // rounds: 150, 150 (quick), then 600, 1200, 1200 ... (slow, the last one repeated)
        for (const [i, least] of [[0, 150], [1, 150], [2, 600], [3, 1200], [4, 1200]]) assert.ok(gaps[i] >= least - 20 && gaps[i] < least + 5000, `attempt ${i + 2} came ${gaps[i]} ms after the one before (${least} ms were asked for)`);
        const e = await accError(page, S, "fx");
        expectAcc(e, "picture after the tile arrived");
        assert.deepEqual(errorsOf(await getEvents(page)).map((x) => x.code), ["http"], "the repeated failures were reported again");
        c.numbers({ requests: times.length, gapsMs: gaps.join(" "), maxRel: e.maxRel });
      },
    });
  });

  await t.test(`${backend}: slow network, progress is reported while tiles download`, async (c) => {
    // 20 kB/s per response: the larger tiles of the small tier take a few hundred milliseconds each
    browser.setIntercept((ctx) => (ctx.path.startsWith(urlPath(S, "")) && ctx.path.endsWith(".png") ? { throttleBps: 20000 } : null));
    const page = await open();
    try {
      const t0 = Date.now();
      await make(page, { backend, tier: S });
      // weights set while loading: lit emitters that are not there yet do not show, nothing breaks
      await setWeights(page, { ...FX, "led.1.c": 1 });
      await setWeights(page, FX);
      await waitTierShown(page, S, 60000);
      const ms = Date.now() - t0;
      const events = await getEvents(page);
      const list = events.filter((e) => e.type === "progress" && e.tier === S);
      const distinct = new Set(list.map((p) => p.loaded)).size;
      const partial = list.filter((p) => p.loaded > 0 && p.loaded < p.total && p.tilesDone === 0).length;
      const e = await accError(page, S, "fx");
      c.numbers({ loadMs: ms, reports: list.length, distinctValues: distinct, reportsBeforeFirstTile: partial, maxRel: e.maxRel });
      for (let i = 1; i < list.length; i++) assert.ok(list[i].loaded >= list[i - 1].loaded, "progress went backwards");
      assert.ok(distinct >= 8, `only ${distinct} different progress values`);
      assert.ok(partial >= 1, "no progress was reported before the first tile was complete (bytes of running downloads must count)");
      // reports are rate limited (80 ms): not one per network chunk
      assert.ok(list.length <= ms / 60 + 12, `${list.length} progress reports in ${ms} ms`);
      expectAcc(e, "picture after the slow load");
      assert.deepEqual(errorsOf(events), []);
      assert.deepEqual(page.problems, []);
    } finally {
      browser.setIntercept(null);
      await browser.closePage(page);
    }
  });

  await t.test(`${backend}: destroy() while loading stops everything quietly`, async (c) => {
    browser.setIntercept((ctx) => (ctx.path.endsWith(".png") && ctx.path.startsWith(urlPath(S, "")) ? { delayMs: 150 } : null));
    const page = await open();
    try {
      await make(page, { backend, tier: L });
      await sleep(200);
      const r = await page.evaluate(async () => {
        const e = window.harness.engine;
        const pending = e.setTier("auto");
        const before = e.info.tier;
        e.destroy();
        const destroyedAt = Date.now();
        e.destroy(); // twice is fine
        const settled = await pending;
        const late = await e.setTier("s");
        e.setWeights({ "room.key": 1 });
        e.setDisplay({ exposureEV: 1 });
        e.requestRender();
        return { before, settled, late, rendered: e.render(), hit: e.hitRegion(10, 10), destroyedAt };
      });
      await sleep(700);
      // When each tile request reached the server, relative to the moment destroy() returned (the page and
      // the server read the same clock). A request that a worker had sent a moment before cannot be taken
      // back: it arrives up to a few milliseconds later (measured: 1 to 4 ms, in a third of the runs when a
      // batch of tiles ends at that moment). A loader that went on would ask for the next tiles when those on
      // their way arrive, 150 ms later, and for more after that.
      const IN_FLIGHT_MS = 50;
      const arrivals = browser.server.log.filter((x) => x.path.endsWith(".png")).map((x) => browser.server.startedAt + x.t - r.destroyedAt);
      assert.ok(arrivals.length > 0 && arrivals.every((ms) => Number.isFinite(ms)) && arrivals.some((ms) => ms <= 0), "the case needs tile requests before destroy() to compare with");
      const after = arrivals.filter((ms) => ms > 0);
      const later = after.filter((ms) => ms > IN_FLIGHT_MS).length;
      c.numbers({ requestsAfterDestroy: later, onTheirWayAtDestroy: after.length - later, lastArrivedAfterMs: after.length ? Math.max(...after) : 0 });
      assert.equal(r.settled.ok, false);
      assert.equal(r.late.ok, false);
      assert.equal(r.rendered, false);
      assert.equal(later, 0, `tiles were still requested after destroy() (${after.join(", ")} ms after it)`);
      assert.deepEqual(errorsOf(await getEvents(page)), []);
      assert.deepEqual(page.problems, []);
    } finally {
      browser.setIntercept(null);
      await browser.closePage(page);
    }
  });
}

for (const backend of BACKENDS) await runBackend(backend);

// ------------------------------------------------------------------------------------------------------------
// missing browser features (backend independent parts run once, on WebGL2: it is the fallback these belong to)

await t.test("no workers: tiles are decoded on the main thread", async (c) => {
  const [S] = tierNames;
  for (const [name, initScript, engine] of [
    ["Worker missing", () => { delete window.Worker; }, {}],
    ["Worker constructor throws", () => { window.Worker = function () { throw new Error("blocked by policy"); }; }, {}],
    ["workers: 0", null, { workers: 0 }],
  ]) {
    const page = await open({ initScript });
    try {
      await make(page, { backend: "webgl2", tier: S, ...engine });
      await waitTierShown(page, S);
      const info = await getInfo(page);
      const e = await accError(page, S, "fx");
      c.numbers(`${name}: mode=${info.decoder.mode} reason="${info.decoder.fallbackReason}" maxRel=${e.maxRel.toExponential(2)}`);
      assert.equal(info.decoder.mode, "inline", name);
      assert.ok(info.decoder.fallbackReason, name);
      expectAcc(e, name);
      assert.deepEqual(errorsOf(await getEvents(page)), [], name);
      assert.deepEqual(page.problems, [], name);
    } finally {
      await browser.closePage(page);
    }
  }
});

await t.test("worker script cannot be loaded: fallback to the main thread", async (c) => {
  const [S] = tierNames;
  browser.setIntercept((ctx) => (ctx.path.endsWith("/decode-worker.js") ? { status: 404, body: "not found\n" } : null));
  const page = await open();
  try {
    await make(page, { backend: "webgl2", tier: S });
    await waitTierShown(page, S);
    const info = await getInfo(page);
    const events = await getEvents(page);
    const e = await accError(page, S, "fx");
    const decoder = events.filter((x) => x.type === "status" && x.status === "decoder");
    c.numbers(`mode=${info.decoder.mode} reason="${info.decoder.fallbackReason}" statusEvents=${decoder.length} maxRel=${e.maxRel.toExponential(2)}`);
    assert.equal(info.decoder.mode, "inline");
    assert.ok(decoder.length >= 1, "the change of the decoder mode was not reported");
    expectAcc(e, "picture");
    assert.deepEqual(errorsOf(events), []);
  } finally {
    browser.setIntercept(null);
    await browser.closePage(page);
  }
});

await t.test("no DecompressionStream: the built-in inflate is used", async (c) => {
  const [S] = tierNames;
  // workers have their own global scope, so the fallback is exercised on the main thread (workers: 0)
  const page = await open({ initScript: () => { delete window.DecompressionStream; } });
  try {
    await make(page, { backend: "webgl2", tier: S, workers: 0 });
    await waitTierShown(page, S);
    const info = await getInfo(page);
    const e = await accError(page, S, "fx");
    c.numbers({ decompressionStream: info.decompressionStream ? 1 : 0, maxRel: e.maxRel, decodeMs: info.decodeMs });
    assert.equal(info.decompressionStream, false);
    expectAcc(e, "picture");
    assert.deepEqual(errorsOf(await getEvents(page)), []);
    assert.deepEqual(page.problems, []);
  } finally {
    await browser.closePage(page);
  }
});

// ------------------------------------------------------------------------------------------------------------
// the memory budget of the automatic tier choice: taken from what the browser says about the device

await t.test("memory budget and the rule for phones and tablets: from the device memory, the user agent and the main pointer", async (c) => {
  const [S] = tierNames;
  // Devices as Chromium emulates them (touch, user agent and what it derives from them): not real ones.
  const ANDROID = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36";
  const ANDROID_TABLET = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
  const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1";
  const desktop = {};
  const touchOnly = { hasTouch: true }; // says nothing of a phone, but its main pointer is a finger
  const phone = { hasTouch: true, isMobile: true, userAgent: ANDROID };
  const CAP = 4e6; // plate pixels: the rule for phones and tablets that do not report 8 GB
  const rows = [
    // [what, context, navigator.deviceMemory (null: not there), expected budget in MB, expected limit of the
    //  automatic choice in plate pixels (null: none)]
    ["desktop, 16 GB", desktop, 16, 2048, null],
    ["desktop, 8 GB", desktop, 8, 2048, null],
    ["desktop, 4 GB", desktop, 4, 768, null],
    ["desktop, 2 GB", desktop, 2, 320, null],
    ["desktop, 1 GB", desktop, 1, 160, null],
    ["desktop, nothing reported", desktop, null, 1024, null],
    ["phone, 8 GB", phone, 8, 2048, null],
    ["phone, 4 GB", phone, 4, 768, CAP],
    ["phone, 2 GB", phone, 2, 320, CAP],
    ["phone, 1 GB", phone, 1, 160, CAP],
    ["phone, nothing reported", { hasTouch: true, isMobile: true, userAgent: IPHONE }, null, 512, CAP],
    ["tablet with a mouse (its user agent alone), 4 GB", { userAgent: ANDROID_TABLET }, 4, 768, CAP],
    ["a finger as the main pointer and the user agent of a desktop, 4 GB", touchOnly, 4, 768, CAP],
    ["the same, nothing reported", touchOnly, null, 512, CAP],
    ["the same, 8 GB", touchOnly, 8, 2048, null],
  ];
  const seen = [];
  for (const [what, context, gb, wantMB, wantPixels] of rows) {
    const initScript =
      gb === null
        ? `delete Navigator.prototype.deviceMemory;`
        : `Object.defineProperty(Navigator.prototype, "deviceMemory", { configurable: true, get: () => ${gb} });`;
    const page = await open({ context, initScript });
    try {
      await make(page, { backend: "webgl2", tier: S });
      await waitTierShown(page, S);
      const info = await getInfo(page);
      const env = await page.evaluate(() => ({
        memory: navigator.deviceMemory,
        coarse: matchMedia("(pointer: coarse)").matches,
        mobile: navigator.userAgentData ? navigator.userAgentData.mobile : null,
      }));
      assert.equal(env.memory, gb === null ? undefined : gb, `${what}: navigator.deviceMemory in the page`);
      assert.equal(info.deviceMemory, gb, `${what}: the engine reports the device memory`);
      assert.equal(info.memoryBudgetBytes / 1048576, wantMB, `${what}: budget in MB (pointer coarse: ${env.coarse}, userAgentData.mobile: ${env.mobile})`);
      assert.equal(info.autoTierMaxPixels, wantPixels, `${what}: limit of the automatic choice (pointer coarse: ${env.coarse}, userAgentData.mobile: ${env.mobile})`);
      seen.push(`${what}: ${wantMB}${wantPixels ? " capped" : ""}`);
      assert.deepEqual(page.problems, [], what);
    } finally {
      await browser.closePage(page);
    }
  }
  // the budget option replaces the budget and leaves the rule alone; of the limit option and the rule the
  // stricter one holds, and 0 or Infinity switch both off
  // (on a phone that reports 4 GB: this machine's own answer may be 8)
  const fourGB = `Object.defineProperty(Navigator.prototype, "deviceMemory", { configurable: true, get: () => 4 });`;
  const page = await open({ context: phone, initScript: fourGB });
  try {
    await make(page, { backend: "webgl2", tier: S, memoryBudgetMB: 700 });
    const info = await getInfo(page);
    assert.deepEqual([info.memoryBudgetBytes / 1048576, info.autoTierMaxPixels], [700, CAP]);
  } finally {
    await browser.closePage(page);
  }
  for (const [autoTierMaxPixels, want] of [[0, null], [Infinity, null], [123456, 123456], [CAP - 1, CAP - 1], [CAP, CAP], [CAP + 1, CAP], [9e9, CAP]]) {
    const page2 = await open({ context: phone, initScript: fourGB });
    try {
      // (Infinity does not survive the way into the page as JSON: it is put in there)
      const made = await page2.evaluate(
        async ([o, endless]) => {
          if (endless) o.engine.autoTierMaxPixels = Infinity;
          const info = await window.harness.create(o);
          return info.error ? info.error.message : null;
        },
        [{ css: [320, 200], engine: { platesUrl: FIXTURE_PLATES_URL, hdr: false, weights: FX, backend: "webgl2", tier: S, autoTierMaxPixels: autoTierMaxPixels === Infinity ? 1 : autoTierMaxPixels } }, autoTierMaxPixels === Infinity],
      );
      assert.equal(made, null, `option ${autoTierMaxPixels}`);
      assert.equal((await getInfo(page2)).autoTierMaxPixels, want, `option ${autoTierMaxPixels}`);
    } finally {
      await browser.closePage(page2);
    }
  }

  // A phone that reports 4 GB, with a canvas that asks for the largest tier of the installed plate: the
  // automatic choice takes the largest tier of at most 4 megapixels and names what it left out. (With the
  // baked plate of three tiers that is 2k, and 4k is held back; a plate without a tier above 4 megapixels
  // shows its largest and holds nothing back.)
  const sizes = tierNames.map((tier) => ({ tier, pixels: fixture.manifest(tier).width * fixture.manifest(tier).height }));
  const largest = sizes[sizes.length - 1];
  const allowed = sizes.filter((x) => x.pixels <= CAP).pop() || sizes[0];
  const lm = fixture.manifest(largest.tier);
  const css = [Math.ceil(lm.safe_rect[2] * 0.95), Math.ceil(lm.safe_rect[3] * 0.95)];
  const page3 = await open({ context: phone, viewport: { width: 900, height: 700 }, initScript: fourGB });
  let onPhone = null;
  try {
    await make(page3, { backend: "webgl2", tier: "auto" }, css);
    await waitTierShown(page3, allowed.tier, 60000);
    await page3.evaluate(() => window.harness.waitIdle());
    await sleep(500);
    await page3.evaluate(() => window.harness.waitIdle());
    onPhone = await getInfo(page3);
    assert.deepEqual([onPhone.tier, onPhone.tierTarget, onPhone.tierSetting, onPhone.autoTierMaxPixels], [allowed.tier, allowed.tier, "auto", CAP]);
    assert.equal(onPhone.tierHeld, allowed.tier === largest.tier ? null : largest.tier);
    if (allowed.tier !== largest.tier) {
      assert.match(onPhone.tierReason, /takes no plate above 4\.0 megapixels on a phone or a tablet that does not report 8 GB of memory/);
    }
    assert.deepEqual(errorsOf(await getEvents(page3)), []);
    assert.deepEqual(page3.problems, []);
  } finally {
    await browser.closePage(page3);
  }
  c.numbers({
    devices: rows.length,
    desktopMB: "2048/2048/768/320/160/1024",
    phoneMB: "2048/768/320/160/512",
    fingerMB: "768/512/2048",
    capMegapixels: CAP / 1e6,
    phoneCanvas: `${onPhone.canvas.width}x${onPhone.canvas.height}`,
    phoneShows: onPhone.tier,
    phoneHeld: String(onPhone.tierHeld),
  });
  c.note(seen.join("; "));
});

await t.test("a tier above the limit of the automatic choice is not shown first either, unless the setting names it", async (c) => {
  // The manifests of the two smaller tiers cannot be had (a server in trouble: 503), that of the large tier
  // can. The engine shows the smallest tier whose manifest loads first; on a device with a limit on the
  // automatic choice that must not be the tier the limit is there to keep out.
  const [S, M, L] = [tierNames[0], tierNames[1], tierNames[tierNames.length - 1]];
  const area = (tier) => fixture.manifest(tier).width * fixture.manifest(tier).height;
  const asked = [];
  browser.setIntercept((ctx) => {
    if (!ctx.path.endsWith("/manifest.json")) return null;
    asked.push(ctx.path);
    return ctx.path === urlPath(L, "manifest.json") ? null : { status: 503, body: "busy\n" };
  });
  const canvas = [Math.floor(fixture.manifest(L).safe_rect[2] * 1.8), Math.floor(fixture.manifest(L).safe_rect[3] * 1.8)];
  const start = async (engine) => {
    asked.length = 0;
    const page = await open({ viewport: { width: 900, height: 700 } });
    try {
      const info = await make(page, { backend: "webgl2", load: { retries: 1, tierRetryMs: [600000] }, ...engine }, canvas);
      return { page, info };
    } catch (err) {
      await browser.closePage(page);
      return { error: err };
    }
  };
  const limit = { autoTierMaxPixels: area(L) - 1, autoTierMaxWhy: "a device of that kind" };
  try {
    // no limit: the large tier is what there is, and it is shown
    let r = await start({ tier: "auto" });
    assert.ok(r.page, r.error && r.error.message);
    await waitTierShown(r.page, L, 20000);
    assert.deepEqual([(await getInfo(r.page)).tier, (await getInfo(r.page)).autoTierMaxPixels], [L, null]);
    await browser.closePage(r.page);
    // with the limit and the automatic choice: no picture, and the message says what was not tried and why
    r = await start({ tier: "auto", ...limit });
    if (r.page) await browser.closePage(r.page);
    assert.ok(r.error, "the engine started although only a tier above the limit could be loaded");
    assert.match(r.error.message, /No plate could be loaded\./);
    assert.match(r.error.message, new RegExp(`\\(${L} was not tried: no plate above [0-9.]+ megapixels is loaded unasked on a device of that kind\\.\\)$`));
    assert.ok(!asked.includes(urlPath(L, "manifest.json")), "the manifest of the large tier was asked for");
    assert.deepEqual([...new Set(asked)].sort(), [urlPath(S, "manifest.json"), urlPath(M, "manifest.json")].sort());
    // the same with a smaller tier chosen by name: that names another tier, not the large one
    r = await start({ tier: M, ...limit });
    if (r.page) await browser.closePage(r.page);
    assert.ok(r.error, "a setting that names another tier let the large one in");
    assert.match(r.error.message, new RegExp(`\\(${L} was not tried: `));
    // the setting names the large tier: that is asked for, and it is shown
    r = await start({ tier: L, ...limit });
    assert.ok(r.page, r.error && r.error.message);
    await waitTierShown(r.page, L, 20000);
    let info = await getInfo(r.page);
    assert.deepEqual([info.tier, info.tierSetting, info.autoTierMaxPixels, info.tierHeld], [L, L, area(L) - 1, null]);
    await browser.closePage(r.page);
    // a limit that lets the large tier through changes nothing, and the smallest tier there is is exempt:
    // with a limit below every tier the smallest one is still tried (here it fails, and so does the start)
    r = await start({ tier: "auto", autoTierMaxPixels: area(L) });
    assert.ok(r.page, r.error && r.error.message);
    await waitTierShown(r.page, L, 20000);
    await browser.closePage(r.page);
    r = await start({ tier: "auto", autoTierMaxPixels: 1 });
    if (r.page) await browser.closePage(r.page);
    assert.ok(r.error);
    assert.deepEqual([...new Set(asked)], [urlPath(S, "manifest.json")], "with a limit below every tier only the smallest one is tried");
    assert.match(r.error.message, new RegExp(`\\(${M}, ${L} was not tried: `));
    // the ordinary case, all manifests there: the limit costs nothing at the start
    browser.setIntercept(null);
    r = await start({ tier: "auto", ...limit });
    assert.ok(r.page, r.error && r.error.message);
    await waitTierShown(r.page, M, 20000);
    info = await getInfo(r.page);
    assert.deepEqual([info.tier, info.tierHeld, info.tierLeftOut], [M, L, [{ tier: L, by: "limit" }]]);
    await browser.closePage(r.page);
    c.numbers({ limitPixels: area(L) - 1 });
  } finally {
    browser.setIntercept(null);
  }
});

await t.test("backend choice: no WebGPU, no WebGL2, unknown names", async (c) => {
  const [S] = tierNames;
  const noGpu = () => { Object.defineProperty(Navigator.prototype, "gpu", { get: () => undefined, configurable: true }); };
  const noGl = () => {
    const original = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, ...rest) {
      return type === "webgl2" ? null : original.call(this, type, ...rest);
    };
  };
  const attempt = async (initScript, engine) => {
    const page = await open({ initScript });
    try {
      const info = await make(page, { tier: S, ...engine });
      await waitTierShown(page, S);
      const e = await accError(page, S, "fx");
      return { info, maxRel: e.maxRel };
    } catch (err) {
      return { error: err };
    } finally {
      await browser.closePage(page);
    }
  };
  const notes = [];
  // without WebGPU "auto" falls back to WebGL2 and says why
  let r = await attempt(noGpu, { backend: "auto" });
  assert.ok(r.info, r.error && r.error.message);
  assert.equal(r.info.backend, "webgl2");
  assert.match(r.info.backendReason, /^webgl2: .*WebGPU/i);
  expectBelow(r.maxRel, GATE.maxRel, "picture on the fallback backend");
  notes.push(`auto without WebGPU -> ${r.info.backend} (${r.info.backendReason})`);
  // an explicit request is never replaced silently
  r = await attempt(noGpu, { backend: "webgpu" });
  assert.ok(r.error, "createEngine did not reject");
  assert.deepEqual([r.error.code, r.error.fatal], ["no-backend", true]);
  assert.match(r.error.message, /WebGPU was requested but cannot be used/);
  notes.push(`webgpu without WebGPU -> ${r.error.message}`);
  r = await attempt(noGl, { backend: "webgl2" });
  assert.ok(r.error, "createEngine did not reject");
  assert.deepEqual([r.error.code, r.error.fatal], ["no-backend", true]);
  assert.match(r.error.message, /WebGL2 was requested but cannot be used/);
  notes.push(`webgl2 without WebGL2 -> ${r.error.message}`);
  // without WebGL2 "auto" still has WebGPU
  r = await attempt(noGl, { backend: "auto" });
  assert.ok(r.info, r.error && r.error.message);
  assert.equal(r.info.backend, "webgpu");
  // neither
  r = await attempt(() => {
    Object.defineProperty(Navigator.prototype, "gpu", { get: () => undefined, configurable: true });
    const original = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, ...rest) {
      return type === "webgl2" ? null : original.call(this, type, ...rest);
    };
  }, { backend: "auto" });
  assert.ok(r.error, "createEngine did not reject");
  assert.deepEqual([r.error.code, r.error.fatal], ["no-backend", true]);
  assert.match(r.error.message, /no usable GPU backend.*WebGPU:.*WebGL2:/);
  notes.push(`neither -> ${r.error.message}`);
  r = await attempt(null, { backend: "vulkan" });
  assert.ok(r.error);
  assert.equal(r.error.code, "option");
  c.note(notes.join("\n"));
});

await t.test("a server that stops talking: a stalled index or manifest ends in words, and is tried again first", async (c) => {
  const [S] = tierNames;
  const indexPath = `/__mount/${FIXTURE_MOUNT}/index.json`;
  const manifestPath = (tier) => urlPath(tier, "manifest.json");
  const numbers = {};
  const load = { stallMs: 400, retries: 2 };
  const count = (file, mark) => browser.server.log.slice(mark).filter((r) => r.path === file).length;
  try {
    // the index: never answered; headers and nothing else; a few bytes and nothing else
    for (const [name, mode] of [["no answer", { hang: true }], ["headers only", { stallAfter: 0 }], ["stalls half way", { stallAfter: 30 }]]) {
      const mark = browser.server.log.length;
      browser.setIntercept((ctx) => (ctx.path === indexPath ? mode : null));
      const page = await open();
      try {
        const t0 = Date.now();
        const err = await make(page, { backend: "webgl2", load }).then(
          () => null,
          (e) => e,
        );
        const ms = Date.now() - t0;
        assert.ok(err, `${name}: the engine started without an index`);
        assert.deepEqual([err.code, err.fatal], ["network", true], name);
        assert.match(err.message, /^createEngine failed: Could not load the plate index \(http.*index\.json\): connection stalled$/, name);
        assert.equal(count(indexPath, mark), 3, `${name}: attempts (two retries were allowed)`);
        // three attempts of 400 ms and the pauses between them (250 and 500 ms)
        assert.ok(ms >= 1900 && ms < 15000, `${name}: given up after ${ms} ms`);
        numbers[`${name.replace(/ /g, "_")}_ms`] = ms;
      } finally {
        await browser.closePage(page);
      }
    }
    // an index that stalls once and then arrives: nobody notices
    {
      let n = 0;
      browser.setIntercept((ctx) => (ctx.path === indexPath && ++n === 1 ? { stallAfter: 10 } : null));
      const page = await open();
      try {
        const info = await make(page, { backend: "webgl2", tier: S, load });
        await page_waitIdle(page);
        assert.equal(n, 2);
        assert.deepEqual(errorsOf(await getEvents(page)), []);
        // no error, but a status for whoever shows "Loading": the first attempt failed, the next one runs
        const waits = (await getEvents(page)).filter((x) => x.type === "status" && x.status === "plate");
        assert.deepEqual(waits.map((x) => [x.state, x.what, x.tier, x.attempt, x.reason]), [["retrying", "index", null, 1, "connection stalled"]]);
        assert.equal((await getInfo(page)).tier, S);
        assert.ok(info);
      } finally {
        await browser.closePage(page);
      }
    }
    // the smallest tier's manifest stalls: the next one is shown first, and the small one can still be had
    // later by asking for it
    {
      let stall = true;
      browser.setIntercept((ctx) => (stall && ctx.path === manifestPath(S) ? { stallAfter: 100 } : null));
      const page = await open();
      try {
        const t0 = Date.now();
        await make(page, { backend: "webgl2", tier: "auto", load });
        const waits = (await getEvents(page)).filter((x) => x.type === "status" && x.status === "plate");
        assert.deepEqual(waits.map((x) => [x.state, x.what, x.tier, x.attempt, x.reason]), [
          ["retrying", "manifest", S, 1, "connection stalled"],
          ["retrying", "manifest", S, 2, "connection stalled"],
        ]);
        await page_waitIdle(page);
        numbers.smallest_manifest_stalls_ms = Date.now() - t0;
        let info = await getInfo(page);
        const shown = info.tier; // what the automatic choice takes for this canvas, of the tiers that are left
        assert.ok(tierNames.includes(shown) && shown !== S, `shows ${shown}`);
        assert.match(info.tierReason, new RegExp(`${S} could not be used \\(.*connection stalled\\), it will be tried again`));
        assert.deepEqual(info.unusableTiers, [{ tier: S, reason: "connection stalled", transient: true, retrying: true }]);
        assert.deepEqual(errorsOf(await getEvents(page)), [], "a start that found a plate has nothing to report");
        // asked for while it still stalls: refused in words, the picture stays
        let r = await setTier(page, S);
        info = await getInfo(page);
        assert.deepEqual([r.ok, r.tier, info.tier, info.tierComplete], [false, shown, shown, true]);
        const errors = errorsOf(await getEvents(page));
        assert.deepEqual(errors.map((x) => [x.code, x.tier, x.reason, x.showing]), [["tier", S, "connection stalled", shown]]);
        // the server answers again: asking once more brings it
        stall = false;
        r = await setTier(page, S);
        assert.deepEqual([r.ok, r.tier], [true, S]);
        expectAcc(await accError(page, S, "fx"), "the small tier after its manifest arrived");
      } finally {
        await browser.closePage(page);
      }
    }
    c.numbers(numbers);
  } finally {
    browser.setIntercept(null);
  }
});

await t.test("broken plates are refused with a useful message", async (c) => {
  const [S, M] = tierNames;
  const indexPath = `/__mount/${FIXTURE_MOUNT}/index.json`;
  const manifestPath = (tier) => urlPath(tier, "manifest.json");
  const notes = [];
  const attempt = async (intercept, engine = {}) => {
    browser.setIntercept(intercept);
    const page = await open();
    try {
      const info = await make(page, { backend: "webgl2", ...engine });
      return { page, info };
    } catch (err) {
      await browser.closePage(page);
      return { error: err };
    }
  };
  const rewrite = (file, fn) => (ctx) => (ctx.path === file ? { transform: (buf) => Buffer.from(JSON.stringify(fn(JSON.parse(buf.toString("utf8"))))) } : null);
  try {
    const cases = [
      ["index missing", (ctx) => (ctx.path === indexPath ? { status: 404, body: "not found\n" } : null), /index.*404|404.*index/i],
      ["index is not JSON", (ctx) => (ctx.path === indexPath ? { body: "<html>login</html>", headers: { "Content-Type": "text/html" } } : null), /index/i],
      ["index of another format", rewrite(indexPath, (o) => ({ ...o, format: "something-else/9" })), /format/i],
      ["index without tiers", rewrite(indexPath, (o) => ({ ...o, tiers: [] })), /tier/i],
      ["every manifest broken", (ctx) => (ctx.path.endsWith("/manifest.json") ? { body: "{ not json" } : null), /No plate could be loaded/],
    ];
    for (const [name, intercept, pattern] of cases) {
      const r = await attempt(intercept);
      if (r.page) await browser.closePage(r.page);
      assert.ok(r.error, `${name}: createEngine did not reject`);
      assert.equal(r.error.fatal, true, name);
      assert.match(r.error.message, pattern, name);
      notes.push(`${name} -> [${r.error.code}] ${r.error.message}`);
    }
    // the smallest tier's manifest is unusable: the next one is shown first, the broken one cannot be chosen
    for (const [name, intercept] of [
      ["smallest manifest is not JSON", (ctx) => (ctx.path === manifestPath(S) ? { body: "{ not json" } : null)],
      ["smallest manifest has a tile outside the plate", rewrite(manifestPath(S), (m) => {
        m.emitters[0].tiles[0].rect = [10, 0, m.width, m.height];
        return m;
      })],
      ["smallest manifest uses another codec", rewrite(manifestPath(S), (m) => ({ ...m, codec: { name: "linear8" } }))],
    ]) {
      const r = await attempt(intercept, { tier: "auto" });
      assert.ok(r.page, `${name}: ${r.error && r.error.message}`);
      try {
        await page_waitIdle(r.page);
        const info = await getInfo(r.page);
        assert.notEqual(info.tier, S, name);
        assert.equal(info.tierComplete, true, name);
        const e = await accError(r.page, info.tier, "fx");
        expectAcc(e, name);
        const res = await setTier(r.page, S);
        assert.equal(res.ok, false, name);
        notes.push(`${name} -> shows ${info.tier}; setTier("${S}") -> ${res.reason}`);
      } finally {
        await browser.closePage(r.page);
      }
    }
    // a larger tier's manifest is broken: the small one stays, the request is refused
    const r = await attempt((ctx) => (ctx.path === manifestPath(M) ? { status: 500, body: "boom\n" } : null), { tier: M });
    assert.ok(r.page, r.error && r.error.message);
    try {
      const res = await setTier(r.page, M);
      const info = await getInfo(r.page);
      assert.deepEqual([res.ok, res.tier, info.tier, info.tierComplete], [false, S, S, true]);
      const errors = errorsOf(await getEvents(r.page));
      assert.deepEqual(errors.map((x) => [x.code, x.fatal]), [["tier", false]]);
      notes.push(`manifest of ${M} answers 500 -> ${res.reason}`);
    } finally {
      await browser.closePage(r.page);
    }
    c.numbers({ rejected: cases.length, degraded: 4 });
    c.note(notes.join("\n"));
  } finally {
    browser.setIntercept(null);
  }
});

function page_waitIdle(page) {
  return page.evaluate(async () => {
    await window.harness.waitIdle();
    while (!window.harness.engine.info.tierComplete) await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

if (browser) await browser.close();
await t.done();
