// E2E page (integration): index.html itself in headless Chromium, compared with the numpy reference.
//
//   1. First load: the page shows 03 00 22 34 and DEFCON 3 (spec section 7). The weights its simulation gives
//      the engine are the pipeline's reference state (reference_composite.default_weights); the accumulation
//      read back from the engine equals numpy's for these weights (section 4 gate); the canvas as the browser
//      composited it equals the numpy display picture brought to the canvas size (T5 gate).
//   2. The same after the level was changed to 1 with the keyboard.
//   3. The page in the situations of the integration list: localStorage unavailable, no WebGPU (WebGL2 path),
//      390 x 844 upright at device pixel ratio 3, 2560 x 1440, prefers-reduced-motion.
//
// In every case: no console error, no uncaught exception, no unhandled rejection, no failed request, no HTTP
// error and no request that leaves the page origin.
//
// The reference picture: numpy computes the display-linear image for the weights the page reports
// (pipeline/reference_composite.py and pipeline/common/display.py through lib/reference.py). It is brought to
// the canvas size by the rules of sections 5 and 6, written out in float64 in lib/resample.mjs (viewport fit,
// reconstruction filter, edge fill, sRGB encoding); that file shares no code with the engine.
//
// Time: the page reads the clock in one place, Date.now() (main.js). Here Date.now() is replaced, before any
// script of the page runs, by a clock that the test sets; timers and animation frames stay the browser's own.
// The first run therefore stays at 03 00 22 34 for as long as the test needs, and the weights at the moment
// of a screenshot are known exactly.
//
// Everything is read from the installed plate (sizes, regions, safe rectangle, defaults); only the test tier
// is loaded. Pictures are saved in app/tests/out/.
//
//   DEFCON_E2E_ONLY=<text>[,<text>]   run only the cases whose title contains one of the texts
//   DEFCON_E2E_BUDGET_S=<n>           how long a page may take to show the complete tier (default 240)

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { suite, expectBelow } from "./lib/harness.mjs";
import { APP_ROOT, TEST_TIER, ensureDir, readManifest } from "./lib/paths.mjs";
import { fromBase64, imageStats, openBrowser } from "./lib/browser.mjs";
import { decodePng8, encodePng8, pngToRgb8 } from "./lib/png8.mjs";
import { getReference, relativeError } from "./lib/reference.mjs";
import { encode8, fitViewRef, presentRef } from "./lib/resample.mjs";

const MANIFEST = readManifest();
const W = MANIFEST.width;
const H = MANIFEST.height;
const PLATE = { width: W, height: H, safe: MANIFEST.safe_rect || [0, 0, W, H] };
const REGIONS = MANIFEST.regions || {};
const LEVELS = [1, 2, 3, 4, 5].filter((n) => Array.isArray(REGIONS[`level.${n}`]));
const OUT = ensureDir(path.join(APP_ROOT, "tests", "out"));

const T0 = Date.UTC(2027, 0, 4, 9, 0, 0); // the instant of the first load (any instant will do)
const FIRST = { days: 3, hours: 0, minutes: 22, seconds: 34 }; // first run, spec section 7
const FIRST_LEVEL = 3;
const GATE = { accMeanRel: 5e-4, accMaxRel: 3e-3, mean8: 2 }; // spec sections 4 and 10 (T3, T5)
// Not spec gates; the bounds the engine's own presentation test holds (dither of half a code, float32 filter).
const BOUND = { plateMax8: 2, fillMax8: 3 };
const BUDGET_MS = (Number(process.env.DEFCON_E2E_BUDGET_S) > 0 ? Number(process.env.DEFCON_E2E_BUDGET_S) : 240) * 1000;
const ONLY = (process.env.DEFCON_E2E_ONLY || "").split(",").map((s) => s.trim()).filter(Boolean);

const t = suite("E2E page");
const test = async (title, fn) => {
  if (!ONLY.length || ONLY.some((s) => title.includes(s))) await t.test(title, fn);
};

const b = await openBrowser();
const ORIGIN = new URL(b.url).origin;

// -----------------------------------------------------------------------------------------------------------
// in the page

/** Runs before any script of the page: the clock of the test, and a record of unhandled rejections. */
function installProbe(t0) {
  const probe = (window.__e2e = { t: t0, rejections: [] });
  Date.now = () => probe.t;
  window.addEventListener("unhandledrejection", (e) => {
    const r = e.reason;
    probe.rejections.push(String((r && r.message) || r));
  });
}

/** What the page shows right now, and what its engine holds. Runs in the page. */
/** In the page: the weights the simulation gives the engine at the held time, and what the display shows. */
function readSim() {
  const d = window.defconBoard;
  const now = d.now();
  const weights = {};
  for (const [id, w] of d.sim.advance(now).weights) weights[id] = Array.from(w);
  return { now, weights, view: d.sim.view(now) };
}

async function readPage() {
  const d = window.defconBoard;
  const now = d.now();
  // The loop has stepped at this (held) time already: advancing again changes nothing and returns the
  // weights the engine was given.
  const out = d.sim.advance(now);
  const weights = {};
  for (const [id, w] of out.weights) weights[id] = Array.from(w);
  const e = d.engine;
  const info = e.info;
  const acc = await e.readAccumulation();
  const bytes = new Uint8Array(acc.data.buffer, acc.data.byteOffset, acc.data.byteLength);
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  const canvas = document.getElementById("board");
  const r = canvas.getBoundingClientRect();
  return {
    now,
    changed: out.changed,
    view: d.sim.view(now),
    weights,
    acc: { width: acc.width, height: acc.height, data: btoa(s) },
    rect: { x: r.left, y: r.top, width: r.width, height: r.height },
    window: { width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio },
    scroll: { width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight },
    info: {
      backend: info.backend,
      backendReason: info.backendReason,
      tier: info.tier,
      tierComplete: info.tierComplete,
      accumFormat: info.accumFormat,
      canvas: info.canvas,
      fit: info.view,
      display: info.display,
      hdrActive: info.hdrActive,
      checksumFailures: info.checksumFailures,
      tileFailures: info.tileFailures,
      unknownWeightIds: info.unknownWeightIds,
      lastError: info.lastError,
    },
    store: d.store.status(),
    problems: d.problems(),
  };
}

/** Rectangles (CSS pixels) of everything that is drawn over the picture right now. Runs in the page. */
function overlays() {
  const canvas = document.getElementById("board");
  const out = [];
  for (const el of document.querySelectorAll("#app *")) {
    if (el === canvas || el.contains(canvas)) continue;
    const r = el.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) continue;
    if (getComputedStyle(el).visibility !== "visible") continue;
    let opacity = 1;
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) opacity *= Number(getComputedStyle(n).opacity);
    if (!(opacity > 0)) continue;
    out.push({ what: el.id || String(el.className || el.tagName), x: r.left, y: r.top, width: r.width, height: r.height });
  }
  return out;
}

// -----------------------------------------------------------------------------------------------------------
// on the Node side

const BENIGN = /net::ERR_ABORTED/; // requests cut off by a reload or by closing the page

/**
 * Open index.html in a fresh browser context, with the clock held at T0.
 * @param {object} [o] backend ("webgpu" | "webgl2"; default: as shipped, the page chooses), viewport, dpr,
 *        touch, mobile, reducedMotion, initScripts
 */
async function openPage(o = {}) {
  const context = await b.browser.newContext({
    viewport: o.viewport || { width: 1280, height: 800 },
    deviceScaleFactor: o.dpr || 1,
    hasTouch: !!o.touch,
    isMobile: !!o.mobile,
    reducedMotion: o.reducedMotion || "no-preference",
  });
  const page = await context.newPage();
  const p = { context, page, problems: [], warnings: [], requests: [] };
  page.on("console", (m) => {
    if (m.type() === "error") p.problems.push(`console.error: ${m.text()}`);
    else if (m.type() === "warning") p.warnings.push(m.text());
  });
  page.on("pageerror", (e) => p.problems.push(`pageerror: ${e.message}`));
  // On the context: requests of the page, of its frames and of its workers.
  context.on("request", (r) => p.requests.push(r.url()));
  context.on("requestfailed", (r) => p.problems.push(`request failed: ${r.url()} (${(r.failure() && r.failure().errorText) || "?"})`));
  context.on("response", (r) => {
    if (r.status() >= 400) p.problems.push(`http ${r.status()}: ${r.url()}`);
  });
  await page.addInitScript(installProbe, T0);
  for (const script of o.initScripts || []) await page.addInitScript(script);
  p.url = `${b.url}index.html?tier=${encodeURIComponent(TEST_TIER)}${o.backend ? `&backend=${o.backend}` : ""}`;
  await page.goto(p.url);
  await waitLoaded(p);
  return p;
}

/** The test tier is complete on screen and the loading indicator has left. */
async function waitLoaded(p) {
  await p.page.waitForFunction(
    (tier) => {
      const d = window.defconBoard;
      if (!d) return false;
      if (d.fatal) return true;
      const e = d.engine;
      if (!e) return false;
      const i = e.info;
      return i.tier === tier && i.tierComplete && !i.loading && document.getElementById("loading").hidden && document.getElementById("progress").hidden;
    },
    TEST_TIER,
    { timeout: BUDGET_MS, polling: 100 },
  );
  const fatal = await p.page.evaluate(() => window.defconBoard.fatal);
  assert.equal(fatal, null, `the page gave up: ${fatal && fatal.message}`);
}

/** Set the clock of the page (epoch ms). */
const setClock = (p, time) => p.page.evaluate((v) => void (window.__e2e.t = v), time);

/**
 * The loop has taken the present time and the engine has drawn what that changed: three animation frames in
 * a row without an accumulation, a development or a presented frame.
 */
async function rest(p) {
  await p.page.evaluate(async () => {
    const d = window.defconBoard;
    const frame = () => new Promise((resolve) => requestAnimationFrame(() => resolve()));
    const steps = d.loop.stats.steps;
    d.loop.kick();
    const started = performance.now();
    let last = "";
    let same = 0;
    while (same < 3) {
      if (performance.now() - started > 30000) throw new Error("the page did not come to rest within 30 s");
      await frame();
      const c = d.engine.info.counters;
      const key = d.loop.stats.steps > steps && d.engine.debug.idle() ? `${c.accumulations}/${c.developments}/${c.presents}` : "";
      same = key && key === last ? same + 1 : 0;
      last = key;
    }
  });
}

/** Nothing lies over the picture any more (the controls hide after 3 s without input, notices leave). */
async function waitBare(p, timeoutMs = 15000) {
  const started = Date.now();
  let list = await p.page.evaluate(overlays);
  while (list.length && Date.now() - started < timeoutMs) {
    await p.page.waitForTimeout(250);
    list = await p.page.evaluate(overlays);
  }
  return list;
}

/** Screenshot of the canvas as the browser composited it: device pixels, RGB8. Saved as `file`. */
async function shootCanvas(p, rect, file) {
  await p.page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const png = await p.page.screenshot({ clip: rect });
  fs.writeFileSync(file, png);
  const img = decodePng8(png);
  return { width: img.width, height: img.height, data: pngToRgb8(img) };
}

const references = new Map();
/** numpy accumulation and display-linear image for a set of weights (computed once per set, cached on disk). */
async function reference(name, weights, primaries) {
  const key = JSON.stringify([weights, primaries]);
  if (!references.has(key)) {
    const ref = await getReference({ sets: { pipeline: { weights: "default", acc_only: true }, [name]: weights }, displays: [primaries], peaks: [1] });
    references.set(key, { ref, name });
  }
  const { ref, name: stored } = references.get(key);
  return {
    cached: ref.cached,
    pipelineWeights: ref.json("weights_pipeline.json"),
    acc: ref.f32(`acc_${stored}.f32`),
    displayLinear: (glare) => ref.f32(`disp_${stored}_${primaries}_p1_g${glare ? 1 : 0}.f32`),
  };
}

/** Largest difference between two weight sets (ids missing on one side count as zero). */
function weightDistance(a, b2) {
  const rgb = (w) => (w === undefined ? [0, 0, 0] : typeof w === "number" ? [w, w, w] : w);
  let max = 0;
  let worst = null;
  for (const id of new Set([...Object.keys(a), ...Object.keys(b2)])) {
    const x = rgb(a[id]);
    const y = rgb(b2[id]);
    for (let c = 0; c < 3; c++) {
      const d = Math.abs(x[c] - y[c]);
      if (d > max) {
        max = d;
        worst = id;
      }
    }
  }
  return { max, worst };
}

const lit = (weights) => Object.keys(weights).filter((id) => weights[id].some((v) => v > 0));

/** Mean code value of the middle of a manifest region on the canvas. */
function regionMean(shot, view, q) {
  const x0 = Math.ceil(view.ox + (q[0] + 0.2 * q[2]) * view.scale);
  const x1 = Math.floor(view.ox + (q[0] + 0.8 * q[2]) * view.scale);
  const y0 = Math.ceil(view.oy + (q[1] + 0.2 * q[3]) * view.scale);
  const y1 = Math.floor(view.oy + (q[1] + 0.8 * q[3]) * view.scale);
  let sum = 0;
  let n = 0;
  for (let y = Math.max(0, y0); y < Math.min(shot.height, y1); y++) {
    for (let x = Math.max(0, x0); x < Math.min(shot.width, x1); x++) {
      const i = (y * shot.width + x) * 3;
      sum += shot.data[i] + shot.data[i + 1] + shot.data[i + 2];
      n += 3;
    }
  }
  return n ? sum / n : NaN;
}

/**
 * Compare what the page shows with the numpy reference for the weights it reports.
 * @returns the numbers of the comparison and the state that was read; throws when a gate is missed
 */
async function checkPicture(p, name, expectLevel) {
  await rest(p);
  const left = await waitBare(p);
  const s = await p.page.evaluate(readPage);
  assert.equal(s.changed, false, "the loop had not taken the present time when the page came to rest");
  assert.equal(s.now, await p.page.evaluate(() => window.__e2e.t), "the page does not read the clock of the test");
  assert.equal(s.info.tier, TEST_TIER);
  assert.equal(s.info.tierComplete, true);
  assert.deepEqual(s.info.unknownWeightIds, [], "the simulation names emitters the plate does not have");
  assert.deepEqual(Array.from(s.info.checksumFailures), [], "tiles whose checksum did not match");
  assert.deepEqual(Array.from(s.info.tileFailures), [], "tiles that failed to load");
  assert.equal(s.info.lastError, null, "the engine reported an error");
  assert.deepEqual(s.problems, [], "problems the page recorded");
  assert.equal(s.view.level, expectLevel, "DEFCON level");
  assert.deepEqual(
    { days: s.view.days, hours: s.view.hours, minutes: s.view.minutes, seconds: s.view.seconds },
    FIRST,
    "the countdown of the first run",
  );
  assert.equal(s.info.hdrActive, false, "this comparison is for the SDR canvas");
  assert.equal(s.info.display.peak, 1);

  // the canvas fills the window at device-pixel resolution (section 6)
  const dpr = s.window.dpr;
  assert.deepEqual([s.rect.x, s.rect.y, s.rect.width, s.rect.height], [0, 0, s.window.width, s.window.height], "the canvas fills the window");
  assert.deepEqual([s.info.canvas.width, s.info.canvas.height], [Math.round(s.window.width * dpr), Math.round(s.window.height * dpr)], "backing store in device pixels");
  assert.ok(s.scroll.width <= s.window.width && s.scroll.height <= s.window.height, "the page scrolls");
  const cw = s.info.canvas.width;
  const ch = s.info.canvas.height;
  const view = fitViewRef(PLATE, cw, ch);
  expectBelow(Math.abs(s.info.fit.scale - view.scale) / view.scale, 1e-9, "viewport fit, scale");
  expectBelow(Math.max(Math.abs(s.info.fit.ox - view.ox), Math.abs(s.info.fit.oy - view.oy)), 1e-6, "viewport fit, offset (pixels)");

  // accumulation: engine against numpy for the weights of the simulation
  const ref = await reference(name, s.weights, s.info.display.primaries);
  const acc = fromBase64(s.acc.data);
  assert.deepEqual([s.acc.width, s.acc.height], [W, H]);
  const e = relativeError(acc, ref.acc);
  expectBelow(e.meanRel, GATE.accMeanRel, "accumulation vs numpy, mean relative error");
  expectBelow(e.maxRel, GATE.accMaxRel, "accumulation vs numpy, max relative error");

  // the canvas as composited against the reference presentation
  const shotFile = path.join(OUT, `${name}.png`);
  const shot = await shootCanvas(p, s.rect, shotFile);
  assert.deepEqual([shot.width, shot.height], [cw, ch], "screenshot size");
  const want = presentRef(ref.displayLinear(s.info.display.glare), W, H, view, cw, ch);
  const codes = encode8(want.data);
  fs.writeFileSync(path.join(OUT, `${name}.reference.png`), encodePng8(cw, ch, codes));
  const masked = new Uint8Array(cw * ch);
  for (const o of left) {
    for (let y = Math.max(0, Math.floor(o.y * dpr) - 2); y < Math.min(ch, Math.ceil((o.y + o.height) * dpr) + 2); y++) {
      for (let x = Math.max(0, Math.floor(o.x * dpr) - 2); x < Math.min(cw, Math.ceil((o.x + o.width) * dpr) + 2); x++) masked[y * cw + x] = 1;
    }
  }
  let sum = 0;
  let count = 0;
  let plateMax = 0;
  let fillMax = 0;
  let fill = 0;
  let hidden = 0;
  for (let i = 0; i < cw * ch; i++) {
    if (masked[i]) {
      hidden++;
      continue;
    }
    for (let c = 0; c < 3; c++) {
      const d = Math.abs(shot.data[3 * i + c] - codes[3 * i + c]);
      sum += d;
      if (want.outside[i]) {
        if (d > fillMax) fillMax = d;
      } else if (d > plateMax) plateMax = d;
    }
    count += 3;
    if (want.outside[i]) fill++;
  }
  const stats = imageStats(shot.data);
  const levels = {};
  for (const n of LEVELS) levels[n] = regionMean(shot, view, REGIONS[`level.${n}`]);
  const numbers = {
    backend: s.info.backend,
    canvas: `${cw}x${ch}`,
    scale: Number(view.scale.toFixed(4)),
    filter: s.info.fit.filter,
    accFormat: s.info.accumFormat,
    accMeanRel: e.meanRel,
    accMaxRel: e.maxRel,
    meanDiff: sum / count,
    plateMaxDiff: plateMax,
    fillMaxDiff: fillMax,
    fillShare: Number((fill / (cw * ch)).toFixed(4)),
    maskedShare: Number((hidden / (cw * ch)).toFixed(4)),
    colors: stats.colors,
  };
  for (const n of LEVELS) numbers[`level${n}Mean`] = Number(levels[n].toFixed(1));
  assert.ok(stats.colors > 16, `the canvas shows only ${stats.colors} colours`);
  assert.ok(hidden / (cw * ch) < 0.05, `controls cover ${((100 * hidden) / (cw * ch)).toFixed(1)} % of the picture: ${left.map((o) => o.what).join(", ")}`);
  expectBelow(numbers.meanDiff, GATE.mean8, "canvas vs numpy reference, mean abs difference (codes)");
  expectBelow(plateMax, BOUND.plateMax8, "plate area, max difference (codes)");
  expectBelow(fillMax, BOUND.fillMax8, "edge fill, max difference (codes)");
  // the lit panel is the brightest of the five (the lamp behind it adds to the room light on all of them)
  if (LEVELS.includes(expectLevel)) {
    const brightest = LEVELS.reduce((a, n) => (levels[n] > levels[a] ? n : a), LEVELS[0]);
    assert.equal(brightest, expectLevel, `the brightest number panel is ${brightest}, the level is ${expectLevel}`);
  }
  return { state: s, numbers, shot, view, levels, reference: ref, file: shotFile };
}

/** No console errors, exceptions, unhandled rejections, failed requests; every request stays on the origin. */
async function assertClean(p) {
  let rejections = [];
  try {
    rejections = await p.page.evaluate(() => window.__e2e.rejections.splice(0));
  } catch {
    /* the page is gone; what it reported before is in p.problems */
  }
  const bad = [...p.problems.splice(0), ...rejections.map((r) => `unhandled rejection: ${r}`)].filter((text) => !BENIGN.test(text));
  assert.deepEqual(bad, [], "errors in the page");
  const elsewhere = [];
  let local = 0;
  let inline = 0;
  for (const url of p.requests) {
    if (/^(data|blob|about):/i.test(url)) inline++; // carried by the page itself: no network
    else if (new URL(url).origin === ORIGIN) local++;
    else elsewhere.push(url);
  }
  assert.deepEqual(elsewhere, [], "requests outside the page origin");
  assert.ok(local > 0, "no request was recorded at all");
  return { requests: local, inlineRequests: inline, warnings: p.warnings.length, warningTexts: [...new Set(p.warnings.map((w) => w.replace(/\s+/g, " ").slice(0, 160)))] };
}

/** Console warnings do not fail a case; what they said is shown with the result. */
function noteWarnings(c, clean) {
  for (const text of clean.warningTexts.slice(0, 5)) c.note(`console warning: ${text}`);
}

/** Where the centre of a manifest region is on screen (CSS pixels), by the rule of spec section 6. */
function regionPoint(id, state) {
  const q = REGIONS[id];
  const view = fitViewRef(PLATE, state.info.canvas.width, state.info.canvas.height);
  const dpr = state.window.dpr;
  return { x: (view.ox + (q[0] + q[2] / 2) * view.scale) / dpr, y: (view.oy + (q[1] + q[3] / 2) * view.scale) / dpr };
}

const waitLevel = (p, level) => p.page.waitForFunction((n) => window.defconBoard.sim.view(window.defconBoard.now()).level === n, level, { timeout: 5000, polling: 20 });

// -----------------------------------------------------------------------------------------------------------
// 1 and 2: first load and level change against the numpy reference, on both backends

let shipped = null; // backend the page chose by itself

async function againstReference(c, backend, label) {
  const p = await openPage({ backend });
  try {
    const first = await checkPicture(p, `e2e-${label}-default`, FIRST_LEVEL);
    if (backend) assert.equal(first.state.info.backend, backend, `asked for ${backend}: ${first.state.info.backendReason}`);
    else shipped = first.state.info.backend;

    // The weights are the reference state of the pipeline: 03 00 22 34, level 3, the plate's defaults. (A
    // lit lamp rests a hair above 1: its equilibrium includes the room temperature term.)
    const d = weightDistance(first.state.weights, first.reference.pipelineWeights);
    expectBelow(d.max, 1e-3, `weights of the simulation vs reference_composite.default_weights (worst: ${d.worst})`);
    assert.deepEqual(lit(first.state.weights).sort(), lit(Object.fromEntries(Object.entries(first.reference.pipelineWeights).map(([id, w]) => [id, typeof w === "number" ? [w, w, w] : w]))).sort(), "lit emitters");

    // level 1 with the keyboard; just under a second later the lamps have changed over (the display still
    // shows the first second)
    await p.page.keyboard.press("1");
    await waitLevel(p, 1);
    await setClock(p, T0 + 990);
    const after = await checkPicture(p, `e2e-${label}-level1`, 1);
    const w = after.state.weights;
    for (const n of LEVELS) {
      const v = w[`level.${n}`] || [0, 0, 0];
      if (n === 1) assert.ok(v.every((x) => Math.abs(x - 1) < 1e-3), `level.1 is not fully lit: ${v}`);
      else assert.ok(v.every((x) => x === 0), `level.${n} still glows: ${v}`);
    }
    const leds = (weights) => Object.fromEntries(Object.entries(weights).filter(([id]) => !id.startsWith("level.")));
    assert.deepEqual(leds(w), leds(first.state.weights), "everything but the level lamps is unchanged");
    const gain1 = after.levels[1] - first.levels[1];
    const loss3 = first.levels[FIRST_LEVEL] - after.levels[FIRST_LEVEL];
    assert.ok(gain1 > 1 && loss3 > 1, `panel 1 gained ${gain1.toFixed(1)} codes, panel ${FIRST_LEVEL} lost ${loss3.toFixed(1)}`);

    const clean = await assertClean(p);
    c.numbers({
      ...Object.fromEntries(Object.entries(first.numbers).map(([k, v]) => [k, v])),
      weightsVsPipeline: d.max,
      referenceCached: first.reference.cached ? 1 : 0,
    });
    c.numbers(
      `level1: accMeanRel=${after.numbers.accMeanRel.toExponential(2)} accMaxRel=${after.numbers.accMaxRel.toExponential(2)} meanDiff=${after.numbers.meanDiff.toFixed(4)} plateMaxDiff=${after.numbers.plateMaxDiff} fillMaxDiff=${after.numbers.fillMaxDiff} ` +
        LEVELS.map((n) => `level${n}Mean=${after.levels[n].toFixed(1)}`).join(" ") +
        ` panel1Gain=${gain1.toFixed(1)} panel${FIRST_LEVEL}Loss=${loss3.toFixed(1)}`,
    );
    c.numbers({ requests: clean.requests, inlineRequests: clean.inlineRequests, offOrigin: 0, consoleWarnings: clean.warnings });
    noteWarnings(c, clean);
    c.note(`saved ${first.file} and ${after.file}`);
  } finally {
    await p.context.close();
  }
}

await test("as shipped (the page chooses the backend): first load and level 1 against the numpy reference", async (c) => {
  await againstReference(c, null, "shipped");
});

await test("the other backend: first load and level 1 against the numpy reference", async (c) => {
  if (!shipped) return c.skip("the case before did not get as far as naming the backend of the shipped page");
  const other = shipped === "webgpu" ? "webgl2" : "webgpu";
  await againstReference(c, other, other);
});

// -----------------------------------------------------------------------------------------------------------
// 3: the page in other situations (WebGL2 unless the case is about the backend)

/**
 * Picture against the reference, then a level change with the pointer (just under a second later the lamps
 * have changed over), a picture of the whole page, then the list of problems.
 */
async function variant(c, name, options, { level, tap = false, extra } = {}) {
  const p = await openPage(options);
  try {
    const first = await checkPicture(p, name, FIRST_LEVEL);
    const more = extra ? await extra(p, first) : {};
    if (level) {
      const pt = regionPoint(`level.${level}`, first.state);
      if (tap) await p.page.touchscreen.tap(pt.x, pt.y);
      else await p.page.mouse.click(pt.x, pt.y);
      await waitLevel(p, level);
      await setClock(p, T0 + 990);
      await rest(p);
      const s = await p.page.evaluate(readSim);
      for (const n of LEVELS) {
        const v = s.weights[`level.${n}`] || [0, 0, 0];
        if (n === level) assert.ok(v.every((x) => Math.abs(x - 1) < 1e-3), `level.${n} is not fully lit after the ${tap ? "tap" : "click"}: ${v}`);
        else assert.ok(v.every((x) => x === 0), `level.${n} still glows: ${v}`);
      }
      assert.deepEqual([s.view.days, s.view.hours, s.view.minutes, s.view.seconds], [FIRST.days, FIRST.hours, FIRST.minutes, FIRST.seconds], "the display moved");
    }
    await p.page.screenshot({ path: path.join(OUT, `${name}.page.png`) });
    const clean = await assertClean(p);
    c.numbers({ ...first.numbers, ...more, levelSet: level || 0, requests: clean.requests, offOrigin: 0, consoleWarnings: clean.warnings });
    noteWarnings(c, clean);
    return first;
  } finally {
    await p.context.close();
  }
}

await test("localStorage unavailable (the getter throws): the page works and stores nothing", async (c) => {
  const deny = () => {
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("The operation is insecure.", "SecurityError");
      },
    });
  };
  await variant(c, "page-no-localstorage", { backend: "webgl2", initScripts: [deny] }, {
    level: 2,
    extra: async (p, first) => {
      assert.equal(first.state.store.available, false, "the store reports storage as available");
      return { storeAvailable: 0, storeReason: String(first.state.store.reason || "").replace(/\s+/g, "_").slice(0, 60) };
    },
  });
  // nothing was kept: a second visit is a first run again (level 3, 03 00 22 34)
  const p = await openPage({ backend: "webgl2", initScripts: [deny] });
  try {
    const s = await p.page.evaluate(() => window.defconBoard.sim.view(window.defconBoard.now()));
    assert.equal(s.level, FIRST_LEVEL);
    await assertClean(p);
  } finally {
    await p.context.close();
  }
});

await test("WebGPU disabled (navigator.gpu absent): the page as shipped runs on WebGL2", async (c) => {
  const noGpu = () => {
    delete Navigator.prototype.gpu;
    if ("gpu" in navigator) Object.defineProperty(navigator, "gpu", { configurable: true, value: undefined });
  };
  const first = await variant(c, "page-webgl2-only", { initScripts: [noGpu] }, { level: 4 });
  assert.equal(first.state.info.backend, "webgl2", first.state.info.backendReason);
  c.note(`backend reason: ${first.state.info.backendReason}`);
});

await test("390 x 844 upright, device pixel ratio 3, touch: the safe rectangle is whole, bands above and below are filled", async (c) => {
  const first = await variant(c, "page-390x844", { backend: "webgl2", viewport: { width: 390, height: 844 }, dpr: 3, touch: true, mobile: true }, { level: 5, tap: true });
  assert.deepEqual([first.state.window.width, first.state.window.height], [390, 844]);
  assert.equal(first.state.window.dpr, 3);
});

await test("2560 x 1440: the canvas fills the window, the picture is the reference at that size", async (c) => {
  const first = await variant(c, "page-2560x1440", { backend: "webgl2", viewport: { width: 2560, height: 1440 } }, { level: 1 });
  assert.deepEqual([first.state.info.canvas.width, first.state.info.canvas.height], [2560, 1440]);
});

await test("prefers-reduced-motion: no UI transitions, the lamps still warm up and cool down", async (c) => {
  await variant(c, "page-reduced-motion", { backend: "webgl2", reducedMotion: "reduce" }, {
    extra: async (p) => {
      const ui = await p.page.evaluate(() => {
        const longest = (el) => Math.max(...getComputedStyle(el).transitionDuration.split(",").map((v) => parseFloat(v) || 0), ...getComputedStyle(el).animationDuration.split(",").map((v) => parseFloat(v) || 0));
        let max = 0;
        let n = 0;
        for (const el of document.querySelectorAll("#app, #app *")) {
          max = Math.max(max, longest(el));
          n++;
        }
        return { matches: matchMedia("(prefers-reduced-motion: reduce)").matches, longest: max, elements: n };
      });
      assert.equal(ui.matches, true, "the media query does not match in this context");
      assert.equal(ui.longest, 0, "an element of the UI still has a transition or an animation");
      // physics stay: 40 ms after the change the old lamp is still glowing and the new one is on its way up
      await p.page.keyboard.press("1");
      await waitLevel(p, 1);
      await setClock(p, T0 + 40);
      await rest(p);
      const s = await p.page.evaluate(readSim);
      const up = s.weights["level.1"] || [0, 0, 0];
      const down = s.weights[`level.${FIRST_LEVEL}`] || [0, 0, 0];
      assert.ok(up[0] > 0 && up[0] < 1, `level.1 after 28 ms of current: ${up}`);
      assert.ok(down[0] > 0 && down[0] < 1 && down[0] > down[1] && down[1] > down[2], `level.${FIRST_LEVEL} after 40 ms without: ${down}`);
      return { uiElements: ui.elements, longestTransitionS: ui.longest, warmingRed: up[0], coolingRed: down[0] };
    },
  });
});

await b.close();
await t.done();
