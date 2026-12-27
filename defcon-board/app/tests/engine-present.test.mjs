// T5 present (RUNTIME_SPEC sections 5, 6 and 10): the presented canvas is not blank and matches
// `display.to_srgb8` at 1:1 scale within a mean absolute difference of 2/255, on WebGPU and WebGL2.
//
// Also checked here, against a plain float64 reference of the presentation (lib/resample.mjs) that is fed
// with the numpy display-linear image: the viewport fit and its resampling filters, the edge fill, the
// display-p3 canvas, the HDR canvas (WebGPU), the HDR test strip, on-demand rendering, resizing, coordinate
// conversion and hit regions, and that minification does not alias.
//
// Two ways of looking at the canvas are used. capture*() copies it into a 2D canvas in the same task: exact
// values, no compositor. screenshotCanvas() is what the browser composited (colour managed to the sRGB
// screen of the headless browser). Chromium keeps the colour space of the first such copy of a WebGL or
// WebGPU canvas for all later copies, even after the canvas changed its colour space (measured with
// Chromium 138 and 158; the compositor is not affected), so after a colour space change only screenshots are
// trusted here, and the Display P3 capture runs on a page that never copied the canvas before.

import assert from "node:assert/strict";

import { suite, expectBelow } from "./lib/harness.mjs";
import {
  captureFloat,
  captureRgb,
  createEngine,
  diff8,
  getInfo,
  imageStats,
  openBrowser,
  readDisplayLinear,
  screenshotCanvas,
  setDisplay,
  setTier,
  setWeights,
} from "./lib/browser.mjs";
import { absoluteError, getMainReference, getReference } from "./lib/reference.mjs";
import { TEST_TIER, readManifest } from "./lib/paths.mjs";
import { FIXTURE_MOUNT, FIXTURE_PLATES_URL, fixtureWeights, getFixture } from "./lib/fixture.mjs";
import { edgeMeans, encode8, encodeFloat, filterFor, fitViewRef, oetf, p3CodesToSrgb8, presentRef } from "./lib/resample.mjs";

const GATE = { mean8: 2 }; // mean absolute difference in 8-bit code values (spec: 2/255)
const BACKENDS = ["webgpu", "webgl2"];
const MAX_CANVAS = 2048; // largest canvas side these tests create (software GPU)

const t = suite("T5 present");
const manifest = readManifest();
const W = manifest.width;
const H = manifest.height;
const plateGeometry = { width: W, height: H, safe: manifest.safe_rect || [0, 0, W, H] };
let ref = null;
let fixture = null;
let browser = null;
const captures = new Map();

const evalIn = (page, fn, arg) => page.evaluate(fn, arg);
const counters = (page) => evalIn(page, () => window.harness.engine.debug.counters());
const frames = (page, n = 3) => evalIn(page, (k) => window.harness.frames(k), n);

async function start(backend, { css, size, engine = {}, viewport = { width: 640, height: 400 }, dpr = 1 } = {}) {
  if (!browser) browser = await openBrowser({ mounts: { [FIXTURE_MOUNT]: fixture.dir } });
  const page = await browser.openHarness({ viewport, dpr });
  await createEngine(page, { css, size, engine: { backend, tier: TEST_TIER, hdr: false, ...engine } });
  const r = await setTier(page, engine.tier || TEST_TIER);
  assert.equal(r.ok, true, `setTier: ${r.reason}`);
  const info = await getInfo(page);
  assert.equal(info.backend, backend, `asked for ${backend}, got ${info.backend} (${info.backendReason})`);
  return page;
}

await t.test("numpy reference and test plate", async (c) => {
  ref = await getMainReference();
  fixture = await getFixture();
  c.numbers({ plate: `${W}x${H}`, safeRect: plateGeometry.safe.map((v) => +v.toFixed(1)).join(","), cached: ref.cached ? 1 : 0, fixtureCached: fixture.cached ? 1 : 0 });
});

/** Canvas sizes that put the safe-rect fit into every filter regime, with and without uncovered areas. */
function viewCases() {
  const [, , sw, sh] = plateGeometry.safe;
  const make = (name, scale, stretchX, stretchY) => ({ name, cw: Math.max(8, Math.round(sw * scale * stretchX)), ch: Math.max(8, Math.round(sh * scale * stretchY)) });
  const cases = [
    make("minified 0.37x, tall canvas (fill above and below)", 0.37, 1, 2.6),
    make("minified 0.5x, wide canvas (fill left and right)", 0.5, 3.2, 1),
    make("minified 0.8x", 0.8, 1.02, 1.3),
    make("magnified 1.25x (bilinear)", 1.25, 1.1, 1),
    make("magnified 2.2x (bicubic)", 2.2, 1, 1.05),
  ];
  return cases.map((v) => ({ ...v, feasible: v.cw <= MAX_CANVAS && v.ch <= MAX_CANVAS }));
}

async function runBackend(backend) {
  let page = null;
  const fits = W <= MAX_CANVAS && H <= MAX_CANVAS;

  await t.test(`${backend}: 1:1, the canvas is not blank and matches to_srgb8`, async (c) => {
    assert.ok(ref, "reference missing");
    if (!fits) return c.skip(`the ${TEST_TIER} plate (${W} x ${H}) is larger than the ${MAX_CANVAS} px test canvas limit`);
    page = await start(backend, { css: [W, H], viewport: { width: W + 40, height: H + 40 } });
    await setWeights(page, ref.json("weights_default.json"));
    await evalIn(page, () => window.harness.engine.debug.setViewMode("native"));
    const info = await getInfo(page);
    assert.deepEqual([info.canvas.width, info.canvas.height], [W, H], "canvas backing store equals the plate size");
    assert.deepEqual(info.view, { scale: 1, ox: 0, oy: 0, mode: "native", filter: "tent" });
    const want = ref.u8("srgb8_default_srgb.u8");
    const cap = await captureRgb(page);
    assert.equal(cap.drawn, true, "render() must report a presented frame");
    const stats = imageStats(cap.data);
    const d = diff8(cap.data, want);
    captures.set(`${backend}/native`, cap.data);
    const shot = await screenshotCanvas(page);
    assert.deepEqual([shot.width, shot.height], [W, H]);
    const ds = diff8(shot.data, want);
    c.numbers({
      canvasFormat: info.canvas.format,
      colors: stats.colors,
      referenceColors: imageStats(want).colors,
      meanDiff: d.mean,
      maxDiff: d.max,
      screenshotMeanDiff: ds.mean,
      screenshotMaxDiff: ds.max,
      screenshotColors: imageStats(shot.data).colors,
    });
    assert.ok(stats.colors > 16, `the canvas shows only ${stats.colors} colours`);
    expectBelow(d.mean, GATE.mean8, "canvas vs to_srgb8, mean abs difference (codes)");
    expectBelow(ds.mean, GATE.mean8, "screenshot vs to_srgb8, mean abs difference (codes)");
    // Not a spec gate: with a +-0.5 LSB dither no pixel may be further than one code from the reference.
    expectBelow(d.max, 1, "canvas vs to_srgb8, max difference (codes)");
  });

  await t.test(`${backend}: 1:1 on a display-p3 canvas matches to_srgb8(display="p3")`, async (c) => {
    if (!fits) return c.skip("plate larger than the test canvas limit");
    // a page of its own: see the note on canvas copies at the top of this file
    const p3 = await start(backend, { css: [W, H], viewport: { width: W + 40, height: H + 40 } });
    try {
      await setWeights(p3, ref.json("weights_default.json"));
      await evalIn(p3, () => window.harness.engine.debug.setViewMode("native"));
      assert.equal(await setDisplay(p3, { display: "p3" }), true);
      const info = await getInfo(p3);
      if (!info.p3) return c.skip("this canvas does not accept the display-p3 colour space");
      assert.equal(info.canvas.colorSpace, "display-p3");
      assert.equal(info.display.primaries, "p3");
      const wantP3 = ref.u8("srgb8_default_p3.u8");
      const wantSrgb = ref.u8("srgb8_default_srgb.u8");
      const cap = await captureRgb(p3, "display-p3"); // copy in the canvas's own colour space: no conversion
      const d = diff8(cap.data, wantP3);
      // On screen (an sRGB screen here) the browser converts the P3 canvas: the picture must look like the P3
      // codes converted to sRGB, not like the raw codes.
      const managed = p3CodesToSrgb8(wantP3);
      const shot = await screenshotCanvas(p3);
      const dManaged = diff8(shot.data, managed);
      const dRaw = diff8(shot.data, wantP3);
      // back to sRGB while running: the composited picture is the sRGB reference again
      assert.equal(await setDisplay(p3, { display: "auto" }), true);
      const back = await getInfo(p3);
      const shotBack = await screenshotCanvas(p3);
      const dBack = diff8(shotBack.data, wantSrgb);
      c.numbers({
        meanDiff: d.mean,
        maxDiff: d.max,
        screenshotVsManagedMean: dManaged.mean,
        screenshotVsManagedMax: dManaged.max,
        screenshotVsRawCodesMean: dRaw.mean,
        rawVsManagedMean: diff8(wantP3, managed).mean,
        afterAuto: back.canvas.colorSpace,
        afterAutoScreenshotMean: dBack.mean,
        afterAutoScreenshotMax: dBack.max,
      });
      expectBelow(d.mean, GATE.mean8, "p3 canvas vs to_srgb8(p3), mean abs difference (codes)");
      expectBelow(d.max, 1, "p3 canvas vs to_srgb8(p3), max difference (codes)");
      expectBelow(dManaged.mean, GATE.mean8, "screenshot of the p3 canvas vs colour-managed reference, mean (codes)");
      assert.equal(back.canvas.colorSpace, "srgb", "display auto returns to srgb where the screen is not P3");
      assert.equal(back.display.primaries, "srgb");
      expectBelow(dBack.mean, GATE.mean8, "screenshot after returning to srgb vs to_srgb8, mean (codes)");
      assert.deepEqual(p3.problems, []);
    } finally {
      await browser.closePage(p3);
    }
  });

  for (const v of viewCases()) {
    await t.test(`${backend}: viewport fit, ${v.name}`, async (c) => {
      if (!v.feasible) return c.skip(`needs a ${v.cw} x ${v.ch} canvas (limit ${MAX_CANVAS})`);
      if (!page) page = await start(backend, { css: [320, 200] });
      await setWeights(page, ref.json("weights_default.json"));
      await evalIn(page, ([w, h]) => {
        const e = window.harness.engine;
        e.debug.setViewMode("safe");
        e.debug.resize(w, h);
      }, [v.cw, v.ch]);
      const info = await getInfo(page);
      const view = fitViewRef(plateGeometry, v.cw, v.ch);
      for (const k of ["scale", "ox", "oy"]) assert.ok(Math.abs(info.view[k] - view[k]) < 1e-9, `view.${k}: ${info.view[k]} vs ${view[k]}`);
      // the safe rect is fully visible and centred
      const [sx, sy, sw, sh] = plateGeometry.safe;
      const left = view.ox + sx * view.scale;
      const top = view.oy + sy * view.scale;
      assert.ok(left > -1e-6 && top > -1e-6 && left + sw * view.scale < v.cw + 1e-6 && top + sh * view.scale < v.ch + 1e-6, "safe rect not fully visible");
      assert.ok(Math.abs(left - (v.cw - sw * view.scale) / 2) < 1e-6 && Math.abs(top - (v.ch - sh * view.scale) / 2) < 1e-6, "safe rect not centred");
      const f = filterFor(view.scale);
      assert.equal(info.view.filter, f.kind === "mitchell" ? "bicubic" : "tent");

      const dl = ref.f32("disp_default_srgb_p1_g1.f32");
      const want = presentRef(dl, W, H, view, v.cw, v.ch);
      const want8 = encode8(want.data);
      const cap = await captureRgb(page);
      assert.deepEqual([cap.width, cap.height], [v.cw, v.ch]);
      const d = diff8(cap.data, want8);
      // split into the plate and the fill
      let nOut = 0;
      let inSum = 0;
      let inMax = 0;
      let outSum = 0;
      let outMax = 0;
      for (let p = 0; p < want.outside.length; p++) {
        for (let k = 0; k < 3; k++) {
          const e = Math.abs(cap.data[3 * p + k] - want8[3 * p + k]);
          if (want.outside[p]) {
            outSum += e;
            outMax = Math.max(outMax, e);
          } else {
            inSum += e;
            inMax = Math.max(inMax, e);
          }
        }
        if (want.outside[p]) nOut++;
      }
      const nIn = want.outside.length - nOut;
      const numbers = {
        canvas: `${v.cw}x${v.ch}`,
        scale: view.scale,
        filter: `${f.kind}:${+f.radius.toFixed(2)}`,
        meanDiff: d.mean,
        maxDiff: d.max,
        plateMeanDiff: nIn ? inSum / (3 * nIn) : 0,
        plateMaxDiff: inMax,
        fillPixels: nOut,
      };
      if (nOut) {
        numbers.fillMeanDiff = outSum / (3 * nOut);
        numbers.fillMaxDiff = outMax;
        numbers.edgeCodes = edgeMeans(dl, W, H).map((e) => encode8(e).join("/")).join(" ");
      }
      c.numbers(numbers);
      expectBelow(d.mean, GATE.mean8, "canvas vs reference presentation, mean abs difference (codes)");
      // Own bounds, tighter than the spec's: the filter is the documented one (dither +-0.5 LSB plus float
      // rounding), and the fill is the mean colour of the nearest edge band (the engine averages 256 x 16
      // samples of the band; the reference averages all of it).
      expectBelow(inMax, 2, "plate area, max difference (codes)");
      if (nOut) {
        expectBelow(outMax, 3, "edge fill, max difference (codes)");
        // not black, not a copy of the picture: one flat colour per side
        const side = new Map();
        for (let p = 0; p < want.outside.length; p++) {
          if (!want.outside[p]) continue;
          const s = want.outside[p];
          const m = side.get(s) || { min: [255, 255, 255], max: [0, 0, 0] };
          for (let k = 0; k < 3; k++) {
            m.min[k] = Math.min(m.min[k], cap.data[3 * p + k]);
            m.max[k] = Math.max(m.max[k], cap.data[3 * p + k]);
          }
          side.set(s, m);
        }
        for (const [s, m] of side) {
          assert.ok(m.max.every((x, k) => x - m.min[k] <= 1), `fill of side ${s} is not flat: ${m.min} .. ${m.max}`);
          assert.ok(Math.max(...m.max) > 0, `fill of side ${s} is black`);
        }
      }
    });
  }

  await t.test(`${backend}: rendering is on demand`, async (c) => {
    if (!page) page = await start(backend, { css: [320, 200] });
    await setWeights(page, ref.json("weights_default.json"));
    await evalIn(page, () => window.harness.engine.debug.resize(300, 200));
    await frames(page, 4);
    const c0 = await counters(page);
    // idle: nothing happens, however long we wait and however often a frame is requested
    await page.waitForTimeout(400);
    const idle = await evalIn(page, async () => {
      const e = window.harness.engine;
      const drew = [e.render(), e.render()];
      e.requestRender();
      await window.harness.frames(3);
      return drew;
    });
    const c1 = await counters(page);
    assert.deepEqual(idle, [false, false], "render() returns false when nothing changed");
    assert.deepEqual(c1, c0, "an idle engine must not render");
    // the same weights and the same settings again: nothing to do
    await setWeights(page, ref.json("weights_default.json"));
    await setDisplay(page, { exposureEV: 0, glare: true });
    await frames(page);
    assert.deepEqual(await counters(page), c0, "unchanged weights / settings must not render");
    // new weights: accumulate, develop, present, once
    // two changes within one task are coalesced into one frame (two separate calls from the test process can
    // be a frame apart on a loaded machine, so both are made in the page)
    await evalIn(page, ([a, b]) => {
      const e = window.harness.engine;
      e.setWeights(a);
      e.setWeights(b);
    }, [ref.json("weights_scalar.json"), ref.json("weights_rgb.json")]);
    await frames(page);
    const c2 = await counters(page);
    assert.deepEqual([c2.accumulations - c0.accumulations, c2.developments - c0.developments, c2.presents - c0.presents], [1, 1, 1], "weights change");
    // display change: no accumulation
    await setDisplay(page, { exposureEV: 0.5 });
    await frames(page);
    const c3 = await counters(page);
    assert.deepEqual([c3.accumulations - c2.accumulations, c3.developments - c2.developments, c3.presents - c2.presents], [0, 1, 1], "display change");
    // viewport change: present only (the engine draws in the same task so the canvas never shows a cleared frame)
    const drawnInTask = await evalIn(page, () => {
      const e = window.harness.engine;
      const before = e.debug.counters().presents;
      e.debug.resize(280, 180);
      return e.debug.counters().presents - before;
    });
    await frames(page);
    const c4 = await counters(page);
    assert.equal(drawnInTask, 1, "a resize presents within the same task");
    assert.deepEqual([c4.accumulations - c3.accumulations, c4.developments - c3.developments, c4.presents - c3.presents], [0, 0, 1], "viewport change");
    await setDisplay(page, { exposureEV: 0 });
    await frames(page);
    c.numbers({ frames: c4.frames, accumulations: c4.accumulations, developments: c4.developments, presents: c4.presents });
  });

  await t.test(`${backend}: clientToPlate, plateToClient and hitRegion`, async (c) => {
    if (!page) page = await start(backend, { css: [320, 200] });
    // backing store 640 x 300 shown in a 320 x 200 CSS box: different factors in x and y
    await evalIn(page, () => {
      const e = window.harness.engine;
      e.debug.setViewMode("safe");
      e.debug.resize(640, 300);
    });
    const view = fitViewRef(plateGeometry, 640, 300);
    const regions = manifest.regions || {};
    const got = await evalIn(page, (regions) => {
      const e = window.harness.engine;
      const r = window.harness.canvasRect();
      const out = { rect: r, origin: Array.from(e.clientToPlate(r.x, r.y)), far: Array.from(e.clientToPlate(r.x + r.width, r.y + r.height)), named: e.clientToPlate(r.x, r.y).x, trips: [], hits: {}, corners: {} };
      for (const [px, py] of [[0, 0], [10.25, 20.5], [123.4, 56.7], [-5, 3]]) {
        const cl = e.plateToClient(px, py);
        const back = e.clientToPlate(cl[0], cl[1]);
        out.trips.push([px, py, cl[0], cl[1], back[0], back[1], cl.x, cl.y]);
      }
      for (const [id, q] of Object.entries(regions)) {
        const centre = e.plateToClient(q[0] + q[2] / 2, q[1] + q[3] / 2);
        out.hits[id] = e.hitRegion(centre.x, centre.y);
        // just inside and just outside the top-left corner
        const inside = e.plateToClient(q[0] + 0.01, q[1] + 0.01);
        const outside = e.plateToClient(q[0] - 0.01, q[1] - 0.01);
        out.corners[id] = [e.hitRegion(inside.x, inside.y), e.hitRegion(outside.x, outside.y)];
      }
      out.nowhere = e.hitRegion(r.x - 5000, r.y - 5000);
      return out;
    }, regions);
    const kx = got.rect.width / 640;
    const ky = got.rect.height / 300;
    const close = (a, b, what) => assert.ok(Math.abs(a - b) < 1e-6, `${what}: ${a} vs ${b}`);
    close(got.origin[0], -view.ox / view.scale, "clientToPlate(canvas left)");
    close(got.origin[1], -view.oy / view.scale, "clientToPlate(canvas top)");
    close(got.far[0], (640 - view.ox) / view.scale, "clientToPlate(canvas right)");
    close(got.far[1], (300 - view.oy) / view.scale, "clientToPlate(canvas bottom)");
    close(got.named, got.origin[0], "the result also has .x");
    for (const [px, py, cx, cy, bx, by, nx, ny] of got.trips) {
      close(cx, got.rect.x + (view.ox + px * view.scale) * kx, "plateToClient x");
      close(cy, got.rect.y + (view.oy + py * view.scale) * ky, "plateToClient y");
      close(bx, px, "round trip x");
      close(by, py, "round trip y");
      close(nx, cx, ".x");
      close(ny, cy, ".y");
    }
    // expected region: the smallest one that contains the point
    const smallestAt = (x, y) => {
      let best = null;
      let area = Infinity;
      for (const [id, q] of Object.entries(regions)) {
        if (x >= q[0] && y >= q[1] && x < q[0] + q[2] && y < q[1] + q[3] && q[2] * q[3] < area) {
          best = id;
          area = q[2] * q[3];
        }
      }
      return best;
    };
    for (const [id, q] of Object.entries(regions)) {
      assert.equal(got.hits[id], smallestAt(q[0] + q[2] / 2, q[1] + q[3] / 2), `centre of ${id}`);
      assert.equal(got.corners[id][0], smallestAt(q[0] + 0.01, q[1] + 0.01), `inside the corner of ${id}`);
      assert.equal(got.corners[id][1], smallestAt(q[0] - 0.01, q[1] - 0.01), `outside the corner of ${id}`);
    }
    assert.equal(got.nowhere, null);
    c.numbers({ regions: Object.keys(regions).length, scale: view.scale, cssPerCanvasPxX: kx, cssPerCanvasPxY: ky });
  });

  await t.test(`${backend}: no errors in the page`, async () => {
    assert.ok(page, "engine did not start");
    const info = await getInfo(page);
    assert.equal(info.lastError, null, info.lastError && info.lastError.message);
    assert.deepEqual(page.problems, []);
    await browser.closePage(page);
  });

  await t.test(`${backend}: the canvas follows its CSS size at device pixel ratio 2`, async (c) => {
    const p2 = await start(backend, { css: [300, 200], viewport: { width: 700, height: 500 }, dpr: 2, engine: { tier: TEST_TIER } });
    try {
      await setWeights(p2, ref.json("weights_default.json"));
      await frames(p2, 3);
      const a = await getInfo(p2);
      assert.deepEqual([a.canvas.width, a.canvas.height, a.canvas.dpr], [600, 400, 2], "backing store = CSS size x device pixel ratio");
      const va = fitViewRef(plateGeometry, 600, 400);
      assert.ok(Math.abs(a.view.scale - va.scale) < 1e-9);
      const before = await counters(p2);
      await evalIn(p2, () => window.harness.setCss(450, 150));
      await frames(p2, 4);
      const b = await getInfo(p2);
      assert.deepEqual([b.canvas.width, b.canvas.height], [900, 300], "the backing store followed the new CSS size");
      const vb = fitViewRef(plateGeometry, 900, 300);
      for (const k of ["scale", "ox", "oy"]) assert.ok(Math.abs(b.view[k] - vb[k]) < 1e-9, `view.${k}`);
      const after = await counters(p2);
      assert.ok(after.presents > before.presents, "a frame was presented after the resize");
      assert.equal(after.accumulations, before.accumulations, "a resize does not accumulate again");
      // what is on the canvas is the new view
      const want8 = encode8(presentRef(ref.f32("disp_default_srgb_p1_g1.f32"), W, H, vb, 900, 300).data);
      const cap = await captureRgb(p2);
      const d = diff8(cap.data, want8);
      // hit testing in CSS pixels still lands on the right plate pixel
      const hit = await evalIn(p2, () => {
        const e = window.harness.engine;
        const r = window.harness.canvasRect();
        return Array.from(e.clientToPlate(r.x + r.width / 2, r.y + r.height / 2));
      });
      assert.ok(Math.abs(hit[0] - (450 - vb.ox) / vb.scale) < 1e-6 && Math.abs(hit[1] - (150 - vb.oy) / vb.scale) < 1e-6, "clientToPlate at dpr 2");
      c.numbers({ canvasBefore: "600x400", canvasAfter: "900x300", meanDiff: d.mean, maxDiff: d.max });
      expectBelow(d.mean, GATE.mean8, "canvas vs reference presentation after the resize (codes)");
      assert.deepEqual(p2.problems, []);
    } finally {
      await browser.closePage(p2);
    }
  });
}

for (const backend of BACKENDS) await runBackend(backend);

await t.test("WebGPU and WebGL2 present the same picture at 1:1", async (c) => {
  const a = captures.get("webgpu/native");
  const b = captures.get("webgl2/native");
  if (!a || !b) return c.skip("no pair of captures");
  const d = diff8(a, b);
  c.numbers({ meanDiff: d.mean, maxDiff: d.max });
  expectBelow(d.max, 1, "difference between the backends (codes)");
});

// ------------------------------------------------------------------------------------------------------------
// HDR

await t.test("webgpu: HDR canvas (rgba16float, display-p3, extended), peak = headroom", async (c) => {
  assert.ok(ref, "reference missing");
  const fits = W <= MAX_CANVAS && H <= MAX_CANVAS;
  const page = await start("webgpu", { css: fits ? [W, H] : [320, 200], viewport: fits ? { width: W + 40, height: H + 40 } : undefined, engine: { hdr: "force" } });
  try {
    let info = await getInfo(page);
    if (!info.hdrAvailable) return c.skip("this browser does not accept the HDR canvas configuration");
    assert.equal(info.hdrActive, true);
    assert.deepEqual([info.canvas.format, info.canvas.colorSpace, info.canvas.toneMapping], ["rgba16float", "display-p3", "extended"]);
    assert.equal(info.media.dynamicRangeHigh, false, "the headless screen is SDR: HDR is on only because the test forces it");
    assert.equal(info.display.peak, 2, "default headroom 2");
    assert.equal(info.display.primaries, "p3");
    await setWeights(page, ref.json("weights_default.json"));
    // headroom is a setting, 1..8
    await setDisplay(page, { headroom: 99 });
    assert.equal((await getInfo(page)).display.peak, 8);
    await setDisplay(page, { headroom: 0.2 });
    assert.equal((await getInfo(page)).display.peak, 1);
    await setDisplay(page, { headroom: 4 });
    info = await getInfo(page);
    assert.equal(info.display.peak, 4);
    // what the engine develops for the screen is the reference at peak 4, p3
    const on = await readDisplayLinear(page);
    assert.deepEqual([on.display, on.peak], ["p3", 4]);
    const eOn = absoluteError(on.data, ref.f32("disp_default_p3_p4_g1.f32"));
    const off = await readDisplayLinear(page, { glare: false });
    const eOff = absoluteError(off.data, ref.f32("disp_default_p3_p4_g0.f32"));
    // Midtones do not change with peak, highlights gain range (spec section 5). A midtone pixel: its brightest
    // channel in the SDR rendering lies between 0.02 and 0.25. The change is measured relative to that level
    // (the tone curve alone moves 0.25 by 3.1 % between peak 1 and peak 4).
    const sdr = ref.f32("disp_default_p3_p1_g1.f32");
    let midChange = 0;
    let midCount = 0;
    let top = 0;
    let sdrTop = 0;
    for (let i = 0; i < sdr.length; i += 3) {
      const level = Math.max(sdr[i], sdr[i + 1], sdr[i + 2]);
      if (level >= 0.02 && level <= 0.25) {
        for (let k = 0; k < 3; k++) midChange = Math.max(midChange, Math.abs(on.data[i + k] - sdr[i + k]) / level);
        midCount++;
      }
      top = Math.max(top, on.data[i], on.data[i + 1], on.data[i + 2]);
      sdrTop = Math.max(sdrTop, level);
    }
    const numbers = { glareOnMeanAbsRelPeak: eOn.meanAbs / 4, glareOffMaxAbs: eOff.maxAbs, midtoneMaxChange: midChange, midtonePixels: midCount, brightestSdr: sdrTop, brightestHdr: top };
    // the canvas itself, read back through a float 2D canvas
    let floatNote = "";
    if (fits) {
      await page.evaluate(() => window.harness.engine.debug.setViewMode("native"));
      const cap = await captureFloat(page, "display-p3");
      if (cap.supported) {
        const want = encodeFloat(ref.f32("disp_default_p3_p4_g1.f32"));
        const e = absoluteError(cap.data, want);
        let capTop = 0;
        for (let i = 0; i < cap.data.length; i++) capTop = Math.max(capTop, cap.data[i]);
        numbers.canvasMeanDiffCodes = e.meanAbs * 255;
        numbers.canvasMaxDiffCodes = e.maxAbs * 255;
        numbers.canvasBrightestEncoded = capTop;
        numbers.referenceBrightestEncoded = oetf(top);
        expectBelow(e.meanAbs * 255, GATE.mean8, "HDR canvas vs extended sRGB of the reference, mean abs difference (codes)");
        expectBelow(e.maxAbs * 255, 2, "HDR canvas vs reference, max difference (codes; half-float canvas, no dither)");
        if (top > 1.05) assert.ok(capTop > 1.02, `the canvas holds no value above SDR white (brightest ${capTop})`);
      } else {
        floatNote = `float canvas readback not available (${cap.reason})`;
      }
    } else {
      floatNote = "plate larger than the test canvas limit";
    }
    // switching HDR off returns to an 8-bit canvas and peak 1
    assert.equal(await setDisplay(page, { hdr: false }), true);
    const sdrInfo = await getInfo(page);
    assert.equal(sdrInfo.hdrActive, false);
    assert.equal(sdrInfo.hdrAvailable, true, "still available, only switched off");
    assert.equal(sdrInfo.display.peak, 1);
    assert.equal(sdrInfo.canvas.toneMapping, "standard");
    assert.ok(/8unorm$/.test(sdrInfo.canvas.format), sdrInfo.canvas.format);
    if (fits) {
      // screenshot, not a canvas copy: see the note at the top of this file
      const shot = await screenshotCanvas(page);
      const d = diff8(shot.data, ref.u8("srgb8_default_srgb.u8"));
      numbers.sdrAgainScreenshotMeanDiff = d.mean;
      numbers.sdrAgainScreenshotMaxDiff = d.max;
      expectBelow(d.mean, GATE.mean8, "after HDR off the composited canvas is the SDR picture again (codes)");
    }
    assert.equal(await setDisplay(page, { hdr: true }), true);
    assert.equal((await getInfo(page)).hdrActive, true);
    c.numbers(numbers);
    if (floatNote) c.note(floatNote);
    expectBelow(eOn.meanAbs / 4, 1e-2, "HDR display-linear, glare on, mean abs error / peak");
    expectBelow(eOff.maxAbs, 2e-3, "HDR display-linear, glare off, max abs error");
    assert.ok(midCount > 0, "the picture has no midtones to compare");
    expectBelow(midChange, 0.04, "change of midtone pixels between peak 1 and peak 4, relative to their level");
    if (sdrTop > 0.9) assert.ok(top > sdrTop * 1.2, "highlights gained no range");
    assert.deepEqual(page.problems, []);
  } finally {
    await browser.closePage(page);
  }
});

await t.test("webgpu: HDR test strip", async (c) => {
  const page = await start("webgpu", { css: [560, 240], viewport: { width: 640, height: 400 }, engine: { hdr: "force" } });
  try {
    const info = await getInfo(page);
    if (!info.hdrAvailable) return c.skip("this browser does not accept the HDR canvas configuration");
    await setWeights(page, ref.json("weights_default.json"));
    const plain = await captureFloat(page, "display-p3");
    if (!plain.supported) return c.skip(`float canvas readback not available (${plain.reason})`);
    const layout = await page.evaluate(() => window.harness.engine.showHdrStrip(true));
    assert.deepEqual(layout.levels, [1, 1.5, 2, 3, 4, 6, 8]);
    assert.equal(layout.hdrActive, true);
    assert.ok(layout.width > 0 && layout.height > 0 && layout.x >= 0 && layout.y >= 0);
    const cap = await captureFloat(page, "display-p3");
    const at = (img, x, y) => img.data[(Math.round(y) * img.width + Math.round(x)) * 3];
    const steps = [0.5, ...layout.levels];
    let worst = 0;
    const seen = [];
    for (let i = 0; i < 7; i++) {
      const cell = layout.width / 7;
      const cy = layout.y + layout.height / 2;
      const outer = at(cap, layout.x + cell * (i + 0.15), cy);
      const inner = at(cap, layout.x + cell * (i + 0.5), cy);
      const gap = at(cap, layout.x + cell * (i + 0.02), cy);
      worst = Math.max(worst, Math.abs(outer - oetf(steps[i + 1])), Math.abs(inner - oetf(steps[i])), Math.abs(gap));
      seen.push(+outer.toFixed(3));
    }
    // outside the strip the picture is untouched
    let outsideDiff = 0;
    for (let y = 0; y < cap.height; y += 7) {
      for (let x = 0; x < cap.width; x += 7) {
        const inside = x >= layout.x - 1 && x <= layout.x + layout.width + 1 && y >= layout.y - 1 && y <= layout.y + layout.height + 1;
        if (!inside) outsideDiff = Math.max(outsideDiff, Math.abs(at(cap, x, y) - at(plain, x, y)));
      }
    }
    // SDR: every patch at or above 1.0 clips to white, only the first inset square stays darker
    await setDisplay(page, { hdr: false });
    const sdr = await screenshotCanvas(page); // after a colour space change: screenshot (see the top of this file)
    assert.deepEqual([sdr.width, sdr.height], [cap.width, cap.height]);
    const sdrAt = (x, y) => sdr.data[(Math.round(y) * sdr.width + Math.round(x)) * 3];
    const cell = layout.width / 7;
    const cy = layout.y + layout.height / 2;
    const sdrOuter = [0, 3, 6].map((i) => sdrAt(layout.x + cell * (i + 0.15), cy));
    const sdrInset = sdrAt(layout.x + cell * 0.5, cy);
    await setDisplay(page, { hdr: true });
    const hidden = await page.evaluate(() => window.harness.engine.showHdrStrip(false));
    assert.equal(hidden, null);
    const gone = await captureFloat(page, "display-p3");
    const restored = absoluteError(gone.data, plain.data).maxAbs;
    c.numbers({ patches: seen.join(","), worstEncodedError: worst, outsideDiff, sdrPatches: sdrOuter.join(","), sdrFirstInset: sdrInset, restoredMaxDiff: restored });
    expectBelow(worst, 3e-3, "patch values vs extended sRGB of 0.5, 1, 1.5, 2, 3, 4, 6, 8");
    expectBelow(outsideDiff, 1e-6, "picture outside the strip");
    assert.deepEqual(sdrOuter, [255, 255, 255]);
    assert.ok(Math.abs(sdrInset - Math.round(oetf(0.5) * 255)) <= 1, `first inset square in SDR: ${sdrInset}`);
    expectBelow(restored, 1e-6, "picture after hiding the strip");
    assert.deepEqual(page.problems, []);
  } finally {
    await browser.closePage(page);
  }
});

await t.test("webgl2: HDR is not offered (WebGPU only), the picture stays SDR", async (c) => {
  const page = await start("webgl2", { css: [320, 200], engine: { hdr: "force" } });
  try {
    await setWeights(page, ref.json("weights_default.json"));
    await setDisplay(page, { hdr: true, headroom: 4 });
    const info = await getInfo(page);
    assert.equal(info.hdrAvailable, false);
    assert.equal(info.hdrActive, false);
    assert.equal(info.display.peak, 1);
    assert.equal(info.canvas.format, "rgba8unorm");
    const strip = await page.evaluate(() => window.harness.engine.showHdrStrip(true));
    assert.equal(strip.hdrActive, false);
    const cap = await captureRgb(page);
    c.numbers({ colors: imageStats(cap.data).colors, peak: info.display.peak });
    assert.deepEqual(page.problems, []);
  } finally {
    await browser.closePage(page);
  }
});

// ------------------------------------------------------------------------------------------------------------
// Minification must not alias: a one-pixel checkerboard (the test plate's "checker" region)

for (const backend of BACKENDS) {
  await t.test(`${backend}: a one-pixel checkerboard minifies to a flat tone (no aliasing)`, async (c) => {
    assert.ok(fixture, "fixture missing");
    const tier = fixture.tiers[fixture.tiers.length - 1].tier; // largest
    const man = fixture.manifest(tier);
    const weights = { "room.key": 1 };
    const fref = await getReference({ sets: { key: weights }, displays: ["srgb"], peaks: [1], glare: false }, fixture.tierDir(tier));
    const dl = fref.f32("disp_key_srgb_p1_g0.f32");
    const q = man.regions.checker;
    const geo = { width: man.width, height: man.height, safe: man.safe_rect };
    const page = await start(backend, { css: [320, 200], engine: { platesUrl: FIXTURE_PLATES_URL, tier } });
    try {
      await setWeights(page, weights);
      await setDisplay(page, { glare: false });
      // the checker in the plate itself: two alternating values
      const flatMean = [0, 1, 2].map((k) => {
        let s = 0;
        for (let y = q[1]; y < q[1] + q[3]; y++) for (let x = q[0]; x < q[0] + q[2]; x++) s += dl[(y * man.width + x) * 3 + k];
        return s / (q[2] * q[3]);
      });
      const lo = encode8([dl[(q[1] * man.width + q[0]) * 3]])[0];
      const hi = encode8([dl[(q[1] * man.width + q[0] + 1) * 3]])[0];
      const want = encode8(flatMean);
      const numbers = { tier, checkerCodes: `${lo}/${hi}`, flatCode: want.join("/") };
      for (const scale of [0.5, 0.37, 0.25]) {
        const cw = Math.round(geo.safe[2] * scale);
        const ch = Math.round(geo.safe[3] * scale * 1.2);
        await page.evaluate(([w, h]) => {
          const e = window.harness.engine;
          e.debug.setViewMode("safe");
          e.debug.resize(w, h);
        }, [cw, ch]);
        const view = fitViewRef(geo, cw, ch);
        const cap = await captureRgb(page);
        // canvas pixels whose whole filter footprint lies inside the checker
        const r = Math.max(1, 1 / view.scale);
        const x0 = Math.max(0, Math.ceil(view.ox + (q[0] + r + 0.5) * view.scale));
        const x1 = Math.min(cap.width, Math.floor(view.ox + (q[0] + q[2] - r - 0.5) * view.scale));
        const y0 = Math.max(0, Math.ceil(view.oy + (q[1] + r + 0.5) * view.scale));
        const y1 = Math.min(cap.height, Math.floor(view.oy + (q[1] + q[3] - r - 0.5) * view.scale));
        assert.ok(x1 - x0 >= 3 && y1 - y0 >= 3, `checker too small on a ${cw} x ${ch} canvas`);
        let dev = 0;
        let n = 0;
        for (let y = y0; y < y1; y++) {
          for (let x = x0; x < x1; x++) {
            for (let k = 0; k < 3; k++) dev = Math.max(dev, Math.abs(cap.data[(y * cap.width + x) * 3 + k] - want[k]));
            n++;
          }
        }
        numbers[`scale${scale}_maxDeviation`] = dev;
        numbers[`scale${scale}_pixels`] = n;
      }
      c.numbers(numbers);
      assert.ok(hi - lo > 60, "the checker has too little contrast to test anything");
      // A tent of radius 2 (scale 0.5) and of radius 4 (scale 0.25) weights both checker phases equally: exact
      // mean, up to dither. In between a little of the pattern remains (sinc^2 side lobe, a few per cent of
      // its amplitude). Point sampling or plain bilinear would show the full contrast.
      expectBelow(numbers["scale0.5_maxDeviation"], 1, "scale 0.5: deviation from the mean tone (codes)");
      expectBelow(numbers["scale0.25_maxDeviation"], 1, "scale 0.25: deviation from the mean tone (codes)");
      expectBelow(numbers["scale0.37_maxDeviation"], 0.08 * (hi - lo), "scale 0.37: deviation from the mean tone (codes)");
      assert.deepEqual(page.problems, []);
    } finally {
      await browser.closePage(page);
    }
  });
}

if (browser) await browser.close();
await t.done();
