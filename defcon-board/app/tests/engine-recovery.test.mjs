// Device loss (WebGPU) and context loss (WebGL2), RUNTIME_SPEC section 4: "Handle device loss / context loss
// by rebuilding from the decoded data (keep or re-fetch as memory allows)."
//
// The loss is real: GPUDevice.destroy() on WebGPU, WEBGL_lose_context on WebGL2. After it the engine has to
// come back by itself with the same picture, whatever it was doing, for each way of keeping the tile data.
// Most cases use the small test plate of lib/fixture.py; one runs on the installed plate.

import assert from "node:assert/strict";

import { suite, expectBelow } from "./lib/harness.mjs";
import {
  captureRgb,
  createEngine,
  diff8,
  getEvents,
  getInfo,
  imageStats,
  openBrowser,
  readAccumulation,
  readDisplayLinear,
  sample,
  setDisplay,
  setTier,
  setWeights,
  waitTierShown,
} from "./lib/browser.mjs";
import { getMainReference, getReference, maxDifference, relativeError } from "./lib/reference.mjs";
import { FIXTURE_MOUNT, FIXTURE_PLATES_URL, fixtureWeights, getFixture } from "./lib/fixture.mjs";
import { TEST_TIER } from "./lib/paths.mjs";

const GATE = { meanRel: 5e-4, maxRel: 3e-3, floor: 1e-3 };
const BACKENDS = ["webgpu", "webgl2"];
const FX = fixtureWeights();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const t = suite("Device and context loss");
let fixture = null;
let browser = null;
let S = "";
let L = "";
const refs = {};

const urlPath = (tier, file) => `/__mount/${FIXTURE_MOUNT}/${tier}/${file}`;
const errorsOf = (events) => events.filter((e) => e.type === "error");
const statusOf = (events) => events.filter((e) => e.type === "status" && (e.status === "lost" || e.status === "restored")).map((e) => e.status);
const tileRequests = (from, tier) => browser.server.log.slice(from).filter((r) => r.path.startsWith(urlPath(tier, "")) && r.path.endsWith(".png")).length;

function make(page, engine, css = [320, 200]) {
  return createEngine(page, { css, engine: { platesUrl: FIXTURE_PLATES_URL, hdr: false, weights: FX, ...engine } });
}
const lose = (page) => page.evaluate(() => window.harness.engine.debug.loseContext());
const waitStatus = (page, status, losses) =>
  page.evaluate(([s, n]) => window.harness.waitEvent(n ? { type: "status", status: s, losses: n } : { type: "status", status: s }, 30000), [status, losses]);
/** Lose the device and wait until the engine reports that it is back and has everything on the GPU again. */
async function loseAndRecover(page, n) {
  await lose(page);
  await waitStatus(page, "restored", n);
  await page.waitForFunction(() => {
    const e = window.harness.engine;
    return !e.info.lost && e.info.tierComplete && e.debug.idle();
  });
}
async function accVsRef(page, tier, set = "fx") {
  const got = await readAccumulation(page);
  const e = relativeError(got.data, refs[tier].f32(`acc_${set}.f32`), GATE.floor);
  return { got, e };
}
function expectAcc(e, what) {
  expectBelow(e.meanRel, GATE.meanRel, `${what}: mean relative error`);
  expectBelow(e.maxRel, GATE.maxRel, `${what}: max relative error`);
}

await t.test("test plate and its numpy reference", async (c) => {
  fixture = await getFixture();
  S = fixture.tiers[0].tier;
  L = fixture.tiers[fixture.tiers.length - 1].tier;
  const dim = { ...FX, "room.key": 0.25, "led.1.c": [1, 0.5, 0.25] };
  for (const tier of [S, L]) {
    refs[tier] = await getReference({ sets: { fx: FX, dim: { weights: dim, acc_only: true } }, displays: ["srgb"], peaks: [1], glare: true }, fixture.tierDir(tier));
  }
  refs.dimWeights = dim;
  browser = await openBrowser({ mounts: { [FIXTURE_MOUNT]: fixture.dir } });
  c.numbers({ tiers: `${S},${L}` });
});

async function runBackend(backend) {
  for (const retain of ["half", "png", "none"]) {
    await t.test(`${backend}: the picture comes back after a loss (tile data kept as "${retain}")`, async (c) => {
      const page = await browser.openHarness({ viewport: { width: 640, height: 400 } });
      try {
        await make(page, { backend, tier: L, retain });
        await waitTierShown(page, L);
        const before = await accVsRef(page, L);
        const dlBefore = await readDisplayLinear(page);
        const capBefore = await captureRgb(page);
        const infoBefore = await getInfo(page);
        assert.equal(infoBefore.retention, retain);
        assert.ok(retain === "none" ? infoBefore.retainedBytes === 0 : infoBefore.retainedBytes > 0, `retained bytes: ${infoBefore.retainedBytes}`);
        const mark = browser.server.log.length;
        const t0 = Date.now();
        await lose(page);
        await waitStatus(page, "lost");
        // while the device is gone: nothing is drawn, readbacks say why, nothing throws
        const during = await page.evaluate(async () => {
          const e = window.harness.engine;
          const out = { lost: e.info.lost, rendered: e.render() };
          try {
            await e.readAccumulation();
            out.read = "resolved";
          } catch (err) {
            out.read = err.code;
          }
          e.setDisplay({ exposureEV: 0 });
          e.requestRender();
          return out;
        });
        await waitStatus(page, "restored", 1);
        await page.waitForFunction(() => window.harness.engine.info.tierComplete && window.harness.engine.debug.idle());
        const ms = Date.now() - t0;
        const after = await accVsRef(page, L);
        const dlAfter = await readDisplayLinear(page);
        const capAfter = await captureRgb(page);
        const info = await getInfo(page);
        const events = await getEvents(page);
        const requests = tileRequests(mark, L);
        const same = maxDifference(after.got.data, before.got.data);
        const sameDl = maxDifference(dlAfter.data, dlBefore.data);
        const sameCap = diff8(capAfter.data, capBefore.data);
        c.numbers({
          recoveryMs: ms,
          retainedBytes: infoBefore.retainedBytes,
          tileRequestsAfterLoss: requests,
          maxRelVsReference: after.e.maxRel,
          accumulationChanged: same.max,
          displayChanged: sameDl.max,
          canvasChanged: sameCap.max,
          gpuBytesBefore: infoBefore.gpuBytesEstimate,
          gpuBytesAfter: info.gpuBytesEstimate,
        });
        // SwiftShader may or may not have noticed the loss by the time of the first probe; when it has:
        if (during.lost) assert.deepEqual([during.rendered, during.read], [false, "device-lost"]);
        assert.deepEqual(statusOf(events), ["lost", "restored"]);
        assert.deepEqual([info.lost, info.losses, info.tier, info.tierComplete], [false, 1, L, true]);
        expectAcc(before.e, "before the loss");
        expectAcc(after.e, "after recovery");
        assert.equal(same.max, 0, "the accumulation differs from before the loss");
        assert.equal(sameDl.max, 0, "the developed picture differs from before the loss");
        assert.equal(sameCap.max, 0, "the canvas differs from before the loss");
        assert.ok(imageStats(capAfter.data).colors > 16, "the canvas is blank after recovery");
        assert.equal(info.gpuBytesEstimate, infoBefore.gpuBytesEstimate, "GPU memory after recovery");
        const tiles = fixture.manifest(L).emitters.reduce((n, e) => n + e.tiles.length, 0);
        assert.equal(requests, retain === "none" ? tiles : 0, "tile downloads after the loss");
        assert.deepEqual(errorsOf(events), []);
        assert.equal(info.tileFailures.length, 0);
        assert.deepEqual(page.problems.filter((p) => !/context lost|CONTEXT_LOST|device (is|was) lost|destroyed/i.test(p)), []);
      } finally {
        await browser.closePage(page);
      }
    });
  }

  await t.test(`${backend}: changes made while the device is lost take effect when it is back`, async (c) => {
    const page = await browser.openHarness({ viewport: { width: 640, height: 400 } });
    try {
      await make(page, { backend, tier: S, hdr: backend === "webgpu" ? "force" : false });
      await waitTierShown(page, S);
      if (backend === "webgl2") await setDisplay(page, { display: "p3" });
      await setDisplay(page, { exposureEV: 0.5, headroom: 3 });
      const cfgBefore = (await getInfo(page)).canvas;
      await lose(page);
      await waitStatus(page, "lost");
      await setWeights(page, refs.dimWeights);
      await setDisplay(page, { exposureEV: -1 });
      await waitStatus(page, "restored", 1);
      await page.waitForFunction(() => window.harness.engine.info.tierComplete && window.harness.engine.debug.idle());
      const { e } = await accVsRef(page, S, "dim");
      const info = await getInfo(page);
      c.numbers({ maxRel: e.maxRel, canvasFormat: info.canvas.format, colorSpace: info.canvas.colorSpace, hdr: info.hdrActive ? 1 : 0, exposureEV: info.settings.exposureEV, peak: info.display.peak });
      expectAcc(e, "weights set during the loss");
      assert.equal(info.settings.exposureEV, -1);
      // the canvas is configured as before: HDR on WebGPU, Display P3 on WebGL2
      assert.deepEqual([info.canvas.format, info.canvas.colorSpace, info.canvas.toneMapping], [cfgBefore.format, cfgBefore.colorSpace, cfgBefore.toneMapping]);
      if (backend === "webgpu") {
        if (cfgBefore.hdr) assert.deepEqual([info.hdrActive, info.display.peak], [true, 3]);
      } else {
        assert.equal(info.canvas.colorSpace, info.p3 ? "display-p3" : "srgb");
        assert.equal(await page.evaluate(() => window.harness.canvas.getContext("webgl2").drawingBufferColorSpace), cfgBefore.colorSpace);
      }
      assert.deepEqual(errorsOf(await getEvents(page)), []);
    } finally {
      await browser.closePage(page);
    }
  });

  await t.test(`${backend}: a loss while tiles are still loading`, async (c) => {
    const numbers = {};
    // when: while the first (small) tier comes in, and while the upgrade loads behind a complete small tier
    for (const when of ["first tier", "upgrade"]) {
      browser.setIntercept((ctx) => (ctx.path.endsWith(".png") && ctx.path.includes(`/__mount/${FIXTURE_MOUNT}/`) ? { delayMs: 60 } : null));
      const page = await browser.openHarness({ viewport: { width: 640, height: 400 } });
      try {
        await make(page, { backend, tier: L });
        if (when === "first tier") {
          await page.waitForFunction(() => {
            const l = window.harness.engine.info.loading;
            return !!l && l.tilesDone >= 3 && !l.done;
          });
        } else {
          await page.waitForFunction(([small, large]) => {
            const i = window.harness.engine.info;
            return i.tier === small && i.tierComplete && !!i.loading && i.loading.tier === large && i.loading.tilesDone >= 5;
          }, [S, L]);
        }
        const at = (await getInfo(page)).loading;
        await lose(page);
        await waitStatus(page, "restored", 1);
        await waitTierShown(page, L, 60000);
        const { e } = await accVsRef(page, L);
        const events = await getEvents(page);
        const key = when === "upgrade" ? "upgrade" : "first";
        numbers[`${key}_lostAtTile`] = `${at.tier}:${at.tilesDone}/${at.tilesTotal}`;
        numbers[`${key}_maxRel`] = e.maxRel;
        expectAcc(e, `${when}: picture at the end`);
        assert.deepEqual(statusOf(events), ["lost", "restored"], when);
        assert.deepEqual(events.filter((x) => x.type === "tier").map((x) => [x.tier, x.final]), [[S, false], [L, true]], when);
        assert.deepEqual(errorsOf(events), [], when);
        const info = await getInfo(page);
        assert.equal(info.tileFailures.length, 0, when);
        // only the large tier is left on the GPU
        if (!numbers.gpuBytes) numbers.gpuBytes = info.gpuBytesEstimate;
        assert.equal(info.gpuBytesEstimate, numbers.gpuBytes, `${when}: GPU memory at the end`);
      } finally {
        browser.setIntercept(null);
        await browser.closePage(page);
      }
    }
    c.numbers(numbers);
  });

  await t.test(`${backend}: losses in a row, and a tier change afterwards`, async (c) => {
    const page = await browser.openHarness({ viewport: { width: 640, height: 400 } });
    try {
      await make(page, { backend, tier: S });
      await waitTierShown(page, S);
      const first = await accVsRef(page, S);
      const gpu = (await getInfo(page)).gpuBytesEstimate;
      for (let n = 1; n <= 3; n++) await loseAndRecover(page, n);
      // a loss right on top of a recovery that has just begun
      await lose(page);
      await waitStatus(page, "lost");
      await page.evaluate(() => window.harness.waitEvent({ type: "status", status: "restored", losses: 4 }, 30000).then(() => window.harness.engine.debug.loseContext()));
      await waitStatus(page, "restored", 5);
      await page.waitForFunction(() => !window.harness.engine.info.lost && window.harness.engine.info.tierComplete && window.harness.engine.debug.idle());
      const again = await accVsRef(page, S);
      const info = await getInfo(page);
      // the engine still does everything else: a tier change, new weights
      const r = await setTier(page, L);
      assert.deepEqual([r.tier, r.ok], [L, true]);
      const large = await accVsRef(page, L);
      await setWeights(page, refs.dimWeights);
      const dim = await accVsRef(page, L, "dim");
      const events = await getEvents(page);
      c.numbers({ losses: info.losses, changedVsFirst: maxDifference(again.got.data, first.got.data).max, maxRelSmall: again.e.maxRel, maxRelLargeAfterwards: large.e.maxRel, maxRelNewWeights: dim.e.maxRel, gpuBytes: info.gpuBytesEstimate });
      assert.equal(info.losses, 5);
      assert.deepEqual(statusOf(events), ["lost", "restored", "lost", "restored", "lost", "restored", "lost", "restored", "lost", "restored"]);
      assert.equal(maxDifference(again.got.data, first.got.data).max, 0, "picture after five losses");
      expectAcc(again.e, "after five losses");
      expectAcc(large.e, "tier change after the losses");
      expectAcc(dim.e, "new weights after the losses");
      assert.equal(info.gpuBytesEstimate, gpu, "GPU memory after five losses");
      assert.deepEqual(errorsOf(events), []);
    } finally {
      await browser.closePage(page);
    }
  });

  await t.test(`${backend}: the installed plate (${TEST_TIER}) comes back after a loss`, async (c) => {
    const ref = await getMainReference();
    const page = await browser.openHarness({ viewport: { width: 640, height: 400 } });
    try {
      await createEngine(page, { css: [320, 200], engine: { backend, tier: TEST_TIER, hdr: false } });
      const r = await setTier(page, TEST_TIER);
      assert.equal(r.ok, true, r.reason);
      await setWeights(page, ref.json("weights_rgb.json"));
      const before = await readAccumulation(page);
      const infoBefore = await getInfo(page);
      const mark = browser.server.log.length;
      const t0 = Date.now();
      await loseAndRecover(page, 1);
      const ms = Date.now() - t0;
      const after = await readAccumulation(page);
      const e = relativeError(after.data, ref.f32("acc_rgb.f32"), GATE.floor);
      const info = await getInfo(page);
      const requests = browser.server.log.slice(mark).filter((x) => x.path.endsWith(".png")).length;
      c.numbers({
        recoveryMs: ms,
        retention: infoBefore.retention,
        retainedMB: infoBefore.retainedBytes / 1048576,
        gpuMB: info.gpuBytesEstimate / 1048576,
        tileRequestsAfterLoss: requests,
        meanRel: e.meanRel,
        maxRel: e.maxRel,
        changed: maxDifference(after.data, before.data).max,
      });
      expectAcc(e, "after recovery");
      assert.equal(maxDifference(after.data, before.data).max, 0, "the accumulation differs from before the loss");
      assert.equal(info.gpuBytesEstimate, infoBefore.gpuBytesEstimate);
      assert.deepEqual(errorsOf(await getEvents(page)), []);
    } finally {
      await browser.closePage(page);
    }
  });
}

for (const backend of BACKENDS) await runBackend(backend);

await t.test("webgpu: when no new device can be had the engine says so, once, and stays quiet", async (c) => {
  const page = await browser.openHarness({ viewport: { width: 640, height: 400 } });
  try {
    await make(page, { backend: "webgpu", tier: S });
    await waitTierShown(page, S);
    const t0 = Date.now();
    await page.evaluate(() => {
      navigator.gpu.requestAdapter = async () => null; // the GPU process does not come back
      window.harness.engine.debug.loseContext();
    });
    await page.evaluate(() => window.harness.waitEvent({ type: "error", code: "device-lost" }, 60000));
    const ms = Date.now() - t0;
    await sleep(300);
    const events = await getEvents(page);
    const errors = errorsOf(events);
    const info = await getInfo(page);
    const s = await sample(page);
    const r = await setTier(page, L);
    c.numbers({ gaveUpAfterMs: ms, errors: errors.length, lost: info.lost ? 1 : 0 });
    c.note(errors[0].message);
    assert.deepEqual(errors.map((e) => [e.code, e.fatal]), [["device-lost", true]]);
    assert.match(errors[0].message, /Reload the page/);
    assert.deepEqual(statusOf(events), ["lost"]);
    assert.equal(info.lost, true);
    assert.equal(s.acc, null);
    assert.ok(ms > 2000, "gave up without trying again");
    assert.equal(typeof r.ok, "boolean");
  } finally {
    await browser.closePage(page);
  }
});

if (browser) await browser.close();
await t.done();
